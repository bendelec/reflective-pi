#!/usr/bin/env node
const { appendFileSync, unlinkSync } = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const task = process.argv.at(-1);
const log = process.env.PI_SUBAGENT_TEST_LOG;
const json = process.argv[process.argv.indexOf("--mode") + 1] === "json";
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
// Channel test mode: "chan:<suffix>" on the task's first line (the parent
// appends a multi-line channel hint after it). The child id derives from the
// suffix so concurrent fake children get distinct sockets. "nosocket" skips
// the server (readiness-timeout path); "hold*" stays alive until cancelled.
const taskHead = task.split("\n")[0];
const chanMode = taskHead.startsWith("chan:") ? taskHead.slice(5) : undefined;
const childId = chanMode ? `fake-child-${chanMode}` : "fake-child";
if (log) appendFileSync(log, `start ${taskHead} ${process.pid}\n`);
if (log) appendFileSync(log, `tasktext ${JSON.stringify(task)}\n`);
if (log && chanMode) {
  appendFileSync(log, `chanenv ${taskHead} parent=${process.env.PI_SUBAGENT_PARENT_ID ?? "(none)"} budget=${process.env.PI_SUBAGENT_CHANNEL_BUDGET ?? "(none)"}\n`);
}
const modelIndex = process.argv.indexOf("--model");
if (log) appendFileSync(log, `model ${taskHead} ${modelIndex >= 0 ? process.argv[modelIndex + 1] : "(none)"}\n`);
if (log) {
  const extensions = process.argv.flatMap((arg, index) => arg === "--extension" ? [process.argv[index + 1]] : []);
  appendFileSync(log, `sampling ${taskHead} ${process.env.PI_WORKSPACE_TEMPLATE_SAMPLING ?? "(none)"} extensions=${JSON.stringify(extensions)} noExtensions=${process.argv.includes("--no-extensions")}\n`);
  appendFileSync(log, `mode ${taskHead} ${json ? "json" : "text"}\n`);
}

process.on("SIGTERM", () => {
  if (log) appendFileSync(log, `cancel ${taskHead} ${process.pid}\n`);
  process.exit(143);
});

let chanSocketPath;
if (chanMode && !chanMode.includes("nosocket") && process.env.PI_SUBAGENT_TEST_IPC_DIR) {
  chanSocketPath = path.join(process.env.PI_SUBAGENT_TEST_IPC_DIR, `${childId}.sock`);
  const server = net.createServer((conn) => {
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      let req;
      try { req = JSON.parse(buf.slice(0, nl)); } catch { req = {}; }
      if (log && req.type === "send") appendFileSync(log, `chansend ${taskHead} ${JSON.stringify(req.text)}\n`);
      const response = req.type === "send"
        ? { ok: true, kind: "send", budgetRemaining: 99 }
        : { ok: true, kind: req.type === "hello" ? "hello" : "info", name: "FakeChild", cwd: process.cwd(), channelOpen: true };
      conn.end(`${JSON.stringify(response)}\n`);
    });
    conn.on("error", () => conn.destroy());
  });
  server.listen(chanSocketPath);
  process.on("exit", () => {
    try { unlinkSync(chanSocketPath); } catch {}
  });
}

if (json) {
  emit({ type: "session", version: 3, id: childId, cwd: process.cwd() });
  emit({ type: "message_start", message: { role: "assistant", content: [] } });
  emit({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
  emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Working on the requested task." } });
  emit({ type: "tool_execution_start", toolCallId: "read-1", toolName: "read", args: { path: "sample.ts" } });
  if (log) appendFileSync(log, `live ${taskHead}\n`);
}

if (chanMode && chanMode.startsWith("hold")) {
  // Stay alive until the parent cancels us. With a socket it keeps the loop
  // running; without one (readiness-timeout test) use a long timer.
  if (chanMode.includes("nosocket")) setTimeout(() => process.exit(0), 30000);
} else setTimeout(() => {
  if (task === "fail") {
    process.stderr.write("test failure\n");
    process.exitCode = 2;
  } else if (json && task === "bad-json") {
    process.stdout.write("not a JSON record\n");
  } else if (json && task === "provider-error") {
    emit({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "test provider error" } });
    emit({ type: "agent_settled" });
  } else if (json) {
    emit({ type: "tool_execution_end", toolCallId: "read-1", toolName: "read", result: { content: [{ type: "text", text: "file checked" }] }, isError: false });
    emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `result ${taskHead}` }], stopReason: "stop" } });
    emit({ type: "agent_settled" });
  } else {
    process.stdout.write(`result ${taskHead}\n`);
  }
  if (log) appendFileSync(log, `finish ${taskHead} ${process.pid}\n`);
  // The channel server keeps the event loop alive; exit explicitly.
  if (chanMode) process.exit(process.exitCode ?? 0);
}, task.startsWith("slow:") || (chanMode && chanMode !== "nosocket") ? 500 : 10);
