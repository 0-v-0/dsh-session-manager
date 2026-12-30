/**
 * Background delete while the subagent preview is still loading
 * (issue: "正在检查关联的子智能体会话期间删除按钮改为可点击，点击时转为后台
 * 扫描和清理，若后台任务中断，重启时自动恢复").
 *
 * Requirements verified:
 *   1. While /delete-preview is still loading, the confirm button is
 *      clickable (confirmDisabled is false).
 *   2. Clicking it enqueues a background delete (/delete-background) instead
 *      of the synchronous /delete, and polls /delete-job until done.
 *   3. On completion the success path mirrors the synchronous delete:
 *      uiWorkspace.clearMain() when the current session was deleted, plus
 *      ctx.sessions.refresh() / ctx.workspaces.refresh().
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mountClient, nodes, text } from "./helpers/client-harness.mjs";

const pendingPreview = () => new Promise(() => {});

test("background delete: confirm is clickable while preview is loading and enqueues a background job (panel)", async () => {
  const app = mountClient({
    sessions: [
      { id: "s1", displayTitle: "Active Session" },
      { id: "s2", displayTitle: "Other Session" }
    ],
    current: "s1",
    // /delete-preview never resolves: the subagent check stays "loading"
    fetchDeletePreview: () => pendingPreview(),
    fetchDeleteBackground: (body) => ({ ok: true, result: { jobId: "job-panel-1", status: "queued", sessionId: body.sessionId } }),
    fetchDeleteJob: () => ({ ok: true, result: { id: "job-panel-1", sessionIds: ["s1"], status: "done", progress: { done: 1, total: 1 }, items: [{ sessionId: "s1", status: "success", subagentCount: 0, deletedSubagents: [], warnings: [] }] } })
  });
  await app.flush();

  // Open the delete confirm dialog for s1
  const s1Row = nodes(app.tree, n => n.props?.["data-session-id"] === "s1")[0];
  assert.ok(s1Row, "s1 row must exist");
  const deleteBtn = nodes(s1Row, n => n.type === "button" && text(n) === "删除会话")[0];
  assert.ok(deleteBtn, "Row delete button must exist");
  deleteBtn.props.onClick();
  await app.flush();

  const confirmDialog = nodes(app.tree, n => n.props?.title === "删除会话")[0];
  assert.ok(confirmDialog, "ConfirmDialog must be open");
  assert.equal(confirmDialog.props.confirmDisabled, false, "Confirm button must be clickable while preview is loading");

  // Click confirm while loading → background delete path (issue-34 already
  // proves confirmDisabled===true maps to a disabled native button)
  await confirmDialog.props.onConfirm();
  await app.flush();

  const bgRequests = app.requests.filter(r => r.url.includes("/delete-background"));
  assert.ok(bgRequests.length >= 1, "must POST /delete-background when clicking during preview loading");
  const syncRequests = app.requests.filter(r => r.url.includes("/delete"));
  assert.ok(
    !syncRequests.some(r => r.url.endsWith("/delete")),
    "synchronous /delete must NOT be called during preview loading"
  );

  assert.ok(app.clearMainCalls.includes("clearMain"), "clearMain must be called when deleting current session in background");
  assert.ok(app.refreshCalls.includes("sessions"), "ctx.sessions.refresh must be called after background delete");
  assert.ok(app.refreshCalls.includes("workspaces"), "ctx.workspaces.refresh must be called after background delete");

  app.dispose();
});

test("background delete: confirm stays clickable after preview error (timeout) and enqueues a background job", async () => {
  const app = mountClient({
    sessions: [
      { id: "s1", displayTitle: "Active Session" }
    ],
    current: "s1",
    // /delete-preview hangs; the client-side 20s timer fires immediately, aborts
    // the request, and the dialog lands in the timeout error state.
    fetchDeletePreview: (options) => new Promise((_, reject) => {
      options?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    }),
    setTimeout: (fn, ms, ...rest) => {
      if (ms >= 20000) { queueMicrotask(fn); return 0; }
      return globalThis.setTimeout(fn, ms, ...rest);
    },
    fetchDeleteBackground: (body) => ({ ok: true, result: { jobId: "job-err-1", status: "queued", sessionId: body.sessionId } }),
    fetchDeleteJob: () => ({
      ok: true,
      result: { id: "job-err-1", sessionIds: ["s1"], status: "done", progress: { done: 1, total: 1 }, items: [{ sessionId: "s1", status: "success" }] }
    })
  });
  await app.flush();

  const s1Row = nodes(app.tree, n => n.props?.["data-session-id"] === "s1")[0];
  assert.ok(s1Row, "s1 row must exist");
  const deleteBtn = nodes(s1Row, n => n.type === "button" && text(n) === "删除会话")[0];
  assert.ok(deleteBtn, "Row delete button must exist");
  deleteBtn.props.onClick();
  await app.flush();

  const dialog = nodes(app.tree, n => n.props?.title === "删除会话")[0];
  assert.ok(dialog, "ConfirmDialog must be open");
  assert.equal(dialog.props.confirmDisabled, false, "Confirm must stay clickable after preview error/timeout");

  await dialog.props.onConfirm();
  await app.flush();

  assert.ok(app.requests.some(r => r.url.includes("/delete-background")), "must POST /delete-background after preview error");
  assert.ok(!app.requests.some(r => r.url.endsWith("/delete")), "synchronous /delete must NOT be used after preview error");

  app.dispose();
});

test("background delete: server 504 delete-preview-timeout also keeps confirm clickable", async () => {
  const app = mountClient({
    sessions: [{ id: "s1", displayTitle: "Active Session" }],
    current: "s1",
    fetchDeletePreview: () => ({ ok: false, code: "delete-preview-timeout", error: "检查关联子智能体会话超时" }),
    fetchDeleteBackground: (body) => ({ ok: true, result: { jobId: "job-504", status: "queued", sessionId: body.sessionId } }),
    fetchDeleteJob: () => ({
      ok: true,
      result: { id: "job-504", sessionIds: ["s1"], status: "done", progress: { done: 1, total: 1 }, items: [{ sessionId: "s1", status: "success" }] }
    })
  });
  await app.flush();
  const row = nodes(app.tree, n => n.props?.["data-session-id"] === "s1")[0];
  nodes(row, n => n.type === "button" && text(n) === "删除会话")[0].props.onClick();
  await app.flush();
  const dialog = nodes(app.tree, n => n.props?.title === "删除会话")[0];
  assert.equal(dialog.props.confirmDisabled, false, "504 timeout must not disable confirm");
  await dialog.props.onConfirm();
  await app.flush();
  assert.ok(app.requests.some(r => r.url.includes("/delete-background")), "504 timeout falls back to background delete");
  app.dispose();
});

test("background delete: header confirm during loading enqueues background job (header)", async () => {
  const app = mountClient({
    sessions: [
      { id: "s1", displayTitle: "Active Session" },
      { id: "s2", displayTitle: "Other Session" }
    ],
    current: "s1",
    fetchDeletePreview: () => pendingPreview(),
    fetchDeleteBackground: (body) => ({ ok: true, result: { jobId: "job-header-1", status: "queued", sessionId: body.sessionId } }),
    fetchDeleteJob: () => ({ ok: true, result: { id: "job-header-1", sessionIds: ["s1"], status: "done", progress: { done: 1, total: 1 }, items: [{ sessionId: "s1", status: "success", subagentCount: 0, deletedSubagents: [], warnings: [] }] } })
  });
  await app.flush();

  await app.mountHeader("s1");
  const deleteBtn = nodes(app.headerTree, n => n.props?.["aria-label"] === "删除会话")[0];
  assert.ok(deleteBtn, "Header delete button must exist");
  deleteBtn.props.onClick({ currentTarget: {} });
  await app.flush();

  const confirmDialog = nodes(app.headerTree, n => n.props?.title === "删除会话")[0];
  assert.ok(confirmDialog, "ConfirmDialog must be open");
  assert.equal(confirmDialog.props.confirmDisabled, false, "Header confirm button must be clickable while preview is loading");

  await confirmDialog.props.onConfirm();
  await app.flush();

  const bgRequests = app.requests.filter(r => r.url.includes("/delete-background"));
  assert.ok(bgRequests.length >= 1, "header must POST /delete-background when clicking during preview loading");
  assert.ok(!app.requests.some(r => r.url.endsWith("/delete")), "synchronous /delete must NOT be called during preview loading");
  assert.ok(app.clearMainCalls.includes("clearMain"), "clearMain must be called when deleting current session in background");
  assert.ok(app.refreshCalls.includes("sessions"), "ctx.sessions.refresh must be called after background delete");

  app.dispose();
});

test("background delete: does NOT clear main view if user switched to another session while the job ran", async () => {
  // Deferred job result: the job stays "running" while the user switches
  let finishJob;
  const jobDone = new Promise(resolve => { finishJob = resolve; });
  const app = mountClient({
    sessions: [
      { id: "s1", displayTitle: "Active Session" },
      { id: "s2", displayTitle: "Other Session" }
    ],
    current: "s1",
    fetchDeletePreview: () => pendingPreview(),
    fetchDeleteBackground: (body) => ({ ok: true, result: { jobId: "job-switch-1", status: "queued", sessionId: body.sessionId } }),
    fetchDeleteJob: () => jobDone
  });
  await app.flush();

  // Enqueue the background delete for s1 while preview is loading (do NOT
  // await onConfirm: the poll loop is now suspended on the pending job result)
  const s1Row = nodes(app.tree, n => n.props?.["data-session-id"] === "s1")[0];
  nodes(s1Row, n => n.type === "button" && text(n) === "删除会话")[0].props.onClick();
  await app.flush();
  const confirmDialog = nodes(app.tree, n => n.props?.title === "删除会话")[0];
  confirmDialog.props.onConfirm();
  await app.flush();

  // The user switches to s2 while the job is still running
  app.setSessions([{ id: "s1", displayTitle: "Active Session" }, { id: "s2", displayTitle: "Other Session" }], "s2");

  // Only now does the background job finish
  finishJob({ ok: true, result: { id: "job-switch-1", sessionIds: ["s1"], status: "done", progress: { done: 1, total: 1 }, items: [{ sessionId: "s1", status: "success", subagentCount: 0, deletedSubagents: [], warnings: [] }] } });
  await app.flush();

  assert.ok(!app.clearMainCalls.includes("clearMain"), "must not clear main view while user is on another session");
  assert.ok(app.refreshCalls.includes("sessions"), "sessions must still refresh so s1 disappears from the list");
  assert.ok(app.refreshCalls.includes("workspaces"), "workspaces must still refresh after background delete");

  app.dispose();
});

test("background delete: synchronous /delete path also keeps current session if the user switched away", async () => {
  // Deferred sync delete response: the request is in flight while the user switches
  let finishDelete;
  const deleteDone = new Promise(resolve => { finishDelete = resolve; });
  const app = mountClient({
    sessions: [
      { id: "s1", displayTitle: "Active Session" },
      { id: "s2", displayTitle: "Other Session" }
    ],
    current: "s1",
    fetchDelete: () => deleteDone
  });
  await app.flush();

  const s1Row = nodes(app.tree, n => n.props?.["data-session-id"] === "s1")[0];
  nodes(s1Row, n => n.type === "button" && text(n) === "删除会话")[0].props.onClick();
  await app.flush();
  const confirmDialog = nodes(app.tree, n => n.props?.title === "删除会话")[0];
  confirmDialog.props.onConfirm();
  await app.flush();

  // The user switches to s2 while the synchronous delete request is in flight
  app.setSessions([{ id: "s1", displayTitle: "Active Session" }, { id: "s2", displayTitle: "Other Session" }], "s2");

  finishDelete({ ok: true, result: { sessionId: "s1", deleted: true } });
  await app.flush();

  assert.ok(!app.clearMainCalls.includes("clearMain"), "sync delete must not clear main view while user is on another session");

  app.dispose();
});

test("background delete: synchronous /delete path is preserved once preview has finished", async () => {
  const app = mountClient({
    sessions: [
      { id: "s1", displayTitle: "Active Session" },
      { id: "s2", displayTitle: "Other Session" }
    ],
    current: "s1"
  });
  await app.flush();

  const s1Row = nodes(app.tree, n => n.props?.["data-session-id"] === "s1")[0];
  const deleteBtn = nodes(s1Row, n => n.type === "button" && text(n) === "删除会话")[0];
  deleteBtn.props.onClick();
  await app.flush();

  const confirmDialog = nodes(app.tree, n => n.props?.title === "删除会话")[0];
  assert.ok(confirmDialog, "ConfirmDialog must be open");
  assert.equal(confirmDialog.props.confirmDisabled, false, "Confirm must be enabled after preview resolves");

  await confirmDialog.props.onConfirm();
  await app.flush();

  assert.ok(app.requests.some(r => r.url.endsWith("/delete")), "finished preview must use synchronous /delete");
  assert.ok(app.clearMainCalls.includes("clearMain"), "clearMain must still be called on the synchronous path");

  app.dispose();
});

// Upstream 0.8.7 replaced the fixed min-height with a reserved-line layout
// (deleteWarning + sm-deleteReserve), so the local hint rows must live inside
// that same reserved block and stay off the measured warning text.
test("delete dialog: reserved warning lines keep the confirm button steady and host the local background hints", () => {
  const app = mountClient();
  const { ConfirmDialog } = app.exports;
  const t = key => app.t(key);
  const base = {
    open: true,
    title: "删除会话",
    confirmDisabled: false,
    onConfirm: () => {},
    onCancel: () => {}
  };
  const loading = app.mountComponent(ConfirmDialog, {
    ...base,
    warning: "checking",
    deleteNotice: { t, running: false, loading: true, failed: false, timedOut: false, issueCount: undefined },
    retryLabel: "重试检查"
  });
  const reserves = nodes(loading.tree, n => n.props?.className?.includes("sm-deleteReserve"));
  assert.ok(reserves.length > 0, "preview states must be reserved before the count arrives");
  assert.ok(text(loading.tree).includes(t("confirm.delete.backgroundHint")), "loading keeps the local background hint visible");

  const timedOut = app.mountComponent(ConfirmDialog, {
    ...base,
    warning: t("confirm.delete.previewTimeout"),
    deleteNotice: { t, running: false, loading: false, failed: true, timedOut: true, issueCount: undefined },
    retryLabel: "重试检查",
    confirmDisabled: false
  });
  assert.ok(text(timedOut.tree).includes(t("confirm.delete.backgroundOnError")));

  timedOut.dispose();
  loading.dispose();
  app.dispose();
});
