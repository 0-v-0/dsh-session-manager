/**
 * Background delete job persistence.
 *
 * Persists asynchronous "scan and clean up" delete jobs (root sessionIds +
 * per-session results) so a job that is interrupted by a DSH restart can be
 * resumed on the next boot. Atomic file writes with an advisory file lock
 * protect multi-process / multi-window concurrent access, mirroring the
 * annotation / workspace-archive stores.
 */
import * as fs from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { assertSessionId, writeTempFile } from "./session-files.js";

const fail = (message, code = "bad-request") => Object.assign(new Error(message), { code });
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const JOB_STATUSES = new Set(["queued", "running", "done", "failed"]);
const ITEM_STATUSES = new Set(["success", "failed"]);

export function newDeleteJobId() {
  return "job-" + randomBytes(6).toString("hex");
}

export function normalizeDeleteJob(job) {
  if (!isRecord(job)) throw fail("删除任务记录必须为对象");
  const id = typeof job.id === "string" && job.id.trim() !== "" ? job.id.trim() : null;
  if (!id) throw fail("删除任务缺少 id");
  const sessionIds = Array.isArray(job.sessionIds) ? [...job.sessionIds] : [];
  for (const sid of sessionIds) assertSessionId(sid);
  if (sessionIds.length === 0) throw fail("删除任务缺少 sessionIds");
  const status = JOB_STATUSES.has(job.status) ? job.status : "queued";
  const createdAt = typeof job.createdAt === "number" && Number.isFinite(job.createdAt) ? job.createdAt : Date.now();
  const updatedAt = typeof job.updatedAt === "number" && Number.isFinite(job.updatedAt) ? job.updatedAt : createdAt;
  const progress = isRecord(job.progress)
    ? { done: Number.isFinite(job.progress.done) ? job.progress.done : 0, total: Number.isFinite(job.progress.total) ? job.progress.total : sessionIds.length }
    : { done: 0, total: sessionIds.length };
  const items = [];
  if (Array.isArray(job.items)) {
    for (const item of job.items) {
      if (!isRecord(item)) continue;
      assertSessionId(item.sessionId);
      items.push({
        sessionId: item.sessionId,
        status: ITEM_STATUSES.has(item.status) ? item.status : "failed",
        subagentCount: Number.isFinite(item.subagentCount) ? item.subagentCount : 0,
        deletedSubagents: Array.isArray(item.deletedSubagents) ? item.deletedSubagents : [],
        warnings: Array.isArray(item.warnings) ? item.warnings : [],
        error: typeof item.error === "string" ? item.error : null
      });
    }
  }
  return { id, sessionIds, status, progress, items, createdAt, updatedAt };
}

export function createDeleteJobStore(directory, { io = fs, lockWaitMs = 3000, memory = false } = {}) {
  if (memory || !directory) {
    let state = { version: 1, jobs: {} };
    return {
      async list() {
        return Object.values(state.jobs).map(normalizeDeleteJob);
      },
      async get(id) {
        if (typeof id !== "string" || !id) return null;
        const job = state.jobs[id];
        return job ? normalizeDeleteJob(job) : null;
      },
      async create({ sessionIds }) {
        const ids = Array.from(new Set((Array.isArray(sessionIds) ? sessionIds : []).filter(id => typeof id === "string" && id.trim() !== "").map(id => id.trim())));
        for (const sid of ids) assertSessionId(sid);
        if (ids.length === 0) throw fail("sessionIds 必须是非空数组");
        const job = normalizeDeleteJob({ id: newDeleteJobId(), sessionIds: ids, status: "queued" });
        state.jobs[job.id] = job;
        return normalizeDeleteJob(job);
      },
      async update(id, patch) {
        if (typeof id !== "string" || !id || !state.jobs[id]) return null;
        state.jobs[id] = normalizeDeleteJob({ ...state.jobs[id], ...patch, id, updatedAt: Date.now() });
        return normalizeDeleteJob(state.jobs[id]);
      },
      async remove(id) {
        if (typeof id !== "string" || !id) return false;
        if (!state.jobs[id]) return false;
        delete state.jobs[id];
        return true;
      },
      async clear() {
        state = { version: 1, jobs: {} };
      }
    };
  }

  const root = resolve(directory);
  const path = join(root, "delete-jobs.v1.json");
  const lockPath = join(root, "delete-jobs.v1.lock");

  let queue = Promise.resolve();
  const enqueue = operation => {
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  };

  const read = async () => {
    let content;
    try {
      const parent = await io.lstat(root);
      if (!parent.isDirectory() || parent.isSymbolicLink()) throw fail("删除任务目录不能是符号链接", "delete-jobs-unavailable");
      const info = await io.lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) throw fail("删除任务文件必须是普通文件", "delete-jobs-unavailable");
      content = await io.readFile(path, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return { version: 1, jobs: {} };
      throw error;
    }
    try {
      const state = JSON.parse(content);
      if (state?.version !== 1 || !isRecord(state.jobs)) throw new Error("schema");
      const normalizedJobs = {};
      for (const [id, item] of Object.entries(state.jobs)) {
        normalizedJobs[id] = normalizeDeleteJob({ ...item, id });
      }
      return { version: 1, jobs: normalizedJobs };
    } catch {
      throw fail("删除任务文件损坏或版本不兼容，已停止写入；请先检查 " + path, "delete-jobs-corrupt");
    }
  };

  const withLock = async operation => {
    await io.mkdir(root, { recursive: true, mode: 0o700 });
    const parent = await io.lstat(root);
    if (!parent.isDirectory() || parent.isSymbolicLink()) throw fail("删除任务目录不能是符号链接", "delete-jobs-unavailable");
    const token = JSON.stringify({ pid: process.pid, token: randomBytes(12).toString("hex") });
    const deadline = Date.now() + lockWaitMs;
    let handle;
    while (!handle) {
      try {
        handle = await io.open(lockPath, "wx", 0o600);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        if (Date.now() >= deadline) throw fail("删除任务正由其他进程写入，请稍后重试", "delete-jobs-busy");
        await delay(Math.min(25, Math.max(1, deadline - Date.now())));
      }
    }
    try {
      await handle.writeFile(token, "utf8");
      return await operation();
    } finally {
      try { await handle.close(); } catch (_) {}
      try { await io.unlink(lockPath); } catch (_) {}
    }
  };

  const write = async state => {
    const raw = JSON.stringify(state, null, 2) + "\n";
    const tempPath = await writeTempFile(path, raw, io);
    await io.rename(tempPath, path);
  };

  return {
    async list() {
      const state = await enqueue(read);
      return Object.values(state.jobs).map(normalizeDeleteJob);
    },
    async get(id) {
      if (typeof id !== "string" || !id) return null;
      const state = await enqueue(read);
      const job = state.jobs[id];
      return job ? normalizeDeleteJob(job) : null;
    },
    async create({ sessionIds }) {
      const ids = Array.from(new Set((Array.isArray(sessionIds) ? sessionIds : []).filter(id => typeof id === "string" && id.trim() !== "").map(id => id.trim())));
      for (const sid of ids) assertSessionId(sid);
      if (ids.length === 0) throw fail("sessionIds 必须是非空数组");
      return enqueue(() => withLock(async () => {
        const state = await read();
        const job = normalizeDeleteJob({ id: newDeleteJobId(), sessionIds: ids, status: "queued" });
        state.jobs[job.id] = job;
        await write(state);
        return normalizeDeleteJob(job);
      }));
    },
    async update(id, patch) {
      if (typeof id !== "string" || !id) return null;
      return enqueue(() => withLock(async () => {
        const state = await read();
        if (!state.jobs[id]) return null;
        state.jobs[id] = normalizeDeleteJob({ ...state.jobs[id], ...patch, id, updatedAt: Date.now() });
        await write(state);
        return normalizeDeleteJob(state.jobs[id]);
      }));
    },
    async remove(id) {
      if (typeof id !== "string" || !id) return false;
      return enqueue(() => withLock(async () => {
        const state = await read();
        if (!state.jobs[id]) return false;
        delete state.jobs[id];
        await write(state);
        return true;
      }));
    },
    async clear() {
      return enqueue(() => withLock(async () => {
        await write({ version: 1, jobs: {} });
      }));
    }
  };
}
