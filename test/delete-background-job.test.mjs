/**
 * Background delete jobs (issue: "正在检查关联的子智能体会话期间删除按钮改为可点击，
 * 点击时转为后台扫描和清理，若后台任务中断，重启时自动恢复").
 *
 * Requirements verified:
 *   1. POST /delete-background returns a job id immediately (queued), without
 *      blocking on the cascade delete.
 *   2. The background pump scans and cleans up the root plus its descendant
 *      subagents, then reports status "done" via GET /delete-job.
 *   3. Per-session results are persisted (items) so an interrupted job can
 *      resume; status "running"/"queued" left on disk is reset to "queued" and
 *      re-pumped on boot.
 *   4. Unknown job ids 404; invalid session ids are rejected.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { encodeFsSessionSegment, encodeProjectSegment } from "../lib/session-files.js";
import { mountPlugin } from "./helpers/plugin-harness.mjs";

const frame = text => zstdCompressSync(Buffer.from(text));

async function fixture(t) {
  const home = await fs.mkdtemp(join(tmpdir(), "dsh-bg-delete-test-"));
  t.after(async () => {
    const rel = relative(resolve(tmpdir()), resolve(home));
    assert.ok(rel.startsWith("dsh-bg-delete-test-") && !rel.includes(sep));
    await fs.rm(home, { recursive: true, force: true });
  });

  await fs.mkdir(join(home, "sessions"), { recursive: true });
  let state = {
    archivedSessionIds: [],
    workspaces: [{ id: "ws1", sessionIds: [] }]
  };

  const entity = {
    id: "ws1",
    title: "ws1",
    path: join(home, "ws1"),
    get record() { return state.workspaces.find(w => w.id === "ws1"); },
    get sessionIds() { return this.record.sessionIds; },
    async attachSession(id) { if (!this.sessionIds.includes(id)) this.record.sessionIds.push(id); },
    async detachSession(id) { this.record.sessionIds = this.sessionIds.filter(x => x !== id); },
  };

  const registry = {
    list: () => [entity],
    requireState: () => state,
    setState: async next => { state = next; },
    enqueueOperation: async operation => operation(),
    headers: new Map(),
    sessionPaths: new Map(),
    invalidSessionPaths: new Map(),
  };

  const liveSessions = new Map();
  const liveAgents = new Map();
  const warnings = [];

  function artifactPath(header, filename = "session.v3.jsonl.zstd") {
    return join(home, "sessions", encodeProjectSegment(header.cwd), encodeFsSessionSegment(header.id), filename);
  }

  const persistence = {
    list: async () => [],
    locate: header => ({ path: artifactPath(header) })
  };

  const services = {
    workspaceRegistry: registry,
    sessionPersistence: persistence,
    dshHomePath: segment => join(home, segment),
    agentPresets: { list: async () => [{ id: "p1" }] },
    sessionProjectionCache: { coldSnapshot: async () => {} },
  };

  const ctx = {
    workspaceRegistry: registry,
    sessions: { get: id => liveSessions.get(id), flush: async () => {} },
    agents: { get: id => liveAgents.get(id) },
    waterfall: async (name, payload, fallback) => typeof fallback === "function" ? fallback() : [],
    parallel: async () => [],
    workspaces: {
      archiveSession: async (sessionId) => {
        state = { ...state, archivedSessionIds: Array.from(new Set([...state.archivedSessionIds, sessionId])) };
      }
    },
    get: name => services[name],
    emit: () => [],
    logger: { info() {}, warn: message => warnings.push(message) },
  };

  async function stage({ id, cwd = join(home, "ws1"), filename = "session.v3.jsonl.zstd", events = [], header: overrides = {} } = {}) {
    const header = { id, cwd, version: 3, agentPreset: "p1", origin: "user", blank: false, ...overrides };
    const path = artifactPath(header, filename);
    const lines = events.map(event => JSON.stringify(event) + "\n");
    const payload = filename.endsWith(".zstd")
      ? Buffer.concat([frame(JSON.stringify(header) + "\n"), ...lines.map(frame)])
      : Buffer.from(JSON.stringify(header) + "\n" + lines.join(""));
    await fs.mkdir(dirname(path), { recursive: true });
    await fs.writeFile(path, payload);
    registry.headers.set(id, header);
    await entity.attachSession(id);
    return { header, path };
  }

  return {
    home,
    stage,
    artifactPath,
    registry,
    services,
    ctx,
    warnings,
    get state() { return state; },
    mount: () => mountPlugin(ctx)
  };
}

async function waitForJob(plugin, jobId, { timeoutMs = 20000, intervalMs = 25 } = {}) {
  const start = Date.now();
  for (;;) {
    const res = await plugin.request("/delete-job?jobId=" + jobId, undefined, "GET");
    if (res.status === 200 && res.data?.ok && res.data.result && ["done", "failed"].includes(res.data.result.status)) {
      return res.data.result;
    }
    if (Date.now() - start > timeoutMs) throw new Error("timeout waiting for job " + jobId);
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}

test("background delete: POST /delete-background enqueues, pump scans and cleans up root + subagents", async t => {
  const f = await fixture(t);

  await f.stage({ id: "parent-1", header: { origin: "user" } });
  await f.stage({ id: "sub-1", header: { origin: "subagent", parentSession: "parent-1" } });
  await f.stage({ id: "sub-2", header: { origin: "subagent", parentSession: "sub-1" } });
  // Normal fork must NOT be deleted
  await f.stage({ id: "fork-1", header: { origin: "fork", parentSession: "parent-1" } });

  const plugin = f.mount();

  const enqueue = await plugin.request("/delete-background", { sessionId: "parent-1" }, "POST");
  assert.equal(enqueue.status, 200);
  assert.equal(enqueue.data.ok, true);
  const jobId = enqueue.data.result.jobId;
  assert.ok(typeof jobId === "string" && jobId.length > 0, "job id must be returned");
  assert.equal(enqueue.data.result.status, "queued");

  const job = await waitForJob(plugin, jobId);
  assert.equal(job.status, "done");
  assert.deepEqual(job.sessionIds, ["parent-1"]);
  assert.equal(job.items.length, 1);
  assert.equal(job.items[0].sessionId, "parent-1");
  assert.equal(job.items[0].status, "success");
  assert.deepEqual(job.items[0].deletedSubagents.sort(), ["sub-1", "sub-2"]);

  // Files for parent + subagents gone; fork preserved
  for (const id of ["parent-1", "sub-1", "sub-2"]) {
    await assert.rejects(fs.lstat(f.artifactPath({ id, cwd: join(f.home, "ws1") })), /ENOENT/);
  }
  await fs.lstat(f.artifactPath({ id: "fork-1", cwd: join(f.home, "ws1") }));
  assert.equal(f.registry.headers.has("fork-1"), true, "fork must survive background delete");
});

test("background delete: job interrupted mid-run resumes on boot", async t => {
  const f = await fixture(t);

  await f.stage({ id: "parent-1", header: { origin: "user" } });
  await f.stage({ id: "sub-1", header: { origin: "subagent", parentSession: "parent-1" } });
  await f.stage({ id: "parent-2", header: { origin: "user" } });

  // Simulate an interruption: the plugin died while a job was "running",
  // with one root already recorded as success (and its files already gone)
  // and the other pending.
  const storeDir = join(f.home, "dsh-session-manager");
  await fs.mkdir(storeDir, { recursive: true });
  await fs.writeFile(join(storeDir, "delete-jobs.v1.json"), JSON.stringify({
    version: 1,
    jobs: {
      "job-interrupted-1": {
        id: "job-interrupted-1",
        sessionIds: ["parent-1", "parent-2"],
        status: "running",
        progress: { done: 1, total: 2 },
        items: [{ sessionId: "parent-1", status: "success", subagentCount: 1, deletedSubagents: ["sub-1"], warnings: [] }],
        createdAt: Date.now() - 1000,
        updatedAt: Date.now() - 500
      }
    }
  }, null, 2) + "\n");
  // The interrupted run had already deleted parent-1 + sub-1 on disk and
  // removed their registry headers (a real completed root)
  for (const id of ["parent-1", "sub-1"]) {
    await fs.rm(dirname(f.artifactPath({ id, cwd: join(f.home, "ws1") })), { recursive: true, force: true });
    f.registry.headers.delete(id);
  }

  const plugin = f.mount();
  await plugin.boot();

  const job = await waitForJob(plugin, "job-interrupted-1");
  assert.equal(job.status, "done");
  assert.equal(job.items.length, 2);
  assert.equal(job.items[0].status, "success", "already-completed root must be skipped, not re-run");
  assert.equal(job.items[1].sessionId, "parent-2");
  assert.equal(job.items[1].status, "success");

  await assert.rejects(fs.lstat(f.artifactPath({ id: "parent-2", cwd: join(f.home, "ws1") })), /ENOENT/);
  // parent-1 + sub-1 already gone from the previous interrupted run
  await assert.rejects(fs.lstat(f.artifactPath({ id: "parent-1", cwd: join(f.home, "ws1") })), /ENOENT/);
  await assert.rejects(fs.lstat(f.artifactPath({ id: "sub-1", cwd: join(f.home, "ws1") })), /ENOENT/);
});

test("background delete: unknown job 404s and empty sessionId is rejected", async t => {
  const f = await fixture(t);
  const plugin = f.mount();

  const missing = await plugin.request("/delete-job?jobId=job-nope", undefined, "GET");
  assert.equal(missing.status, 404);
  assert.equal(missing.data.ok, false);
  assert.equal(missing.data.code, "job-not-found");

  const bad = await plugin.request("/delete-background", { sessionId: "" }, "POST");
  assert.equal(bad.status, 400);
  assert.equal(bad.data.ok, false);

  const noJobId = await plugin.request("/delete-job", undefined, "GET");
  assert.equal(noJobId.status, 400);
  assert.equal(noJobId.data.ok, false);
});
