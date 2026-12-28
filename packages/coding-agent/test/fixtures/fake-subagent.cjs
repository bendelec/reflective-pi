#!/usr/bin/env node
const { appendFileSync } = require("node:fs");

const task = process.argv.at(-1);
const log = process.env.PI_SUBAGENT_TEST_LOG;
const json = process.argv[process.argv.indexOf("--mode") + 1] === "json";
const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
if (log) appendFileSync(log, `start ${task} ${process.pid}\n`);
const modelIndex = process.argv.indexOf("--model");
if (log) appendFileSync(log, `model ${task} ${modelIndex >= 0 ? process.argv[modelIndex + 1] : "(none)"}\n`);
if (log) {
  const extensions = process.argv.flatMap((arg, index) => arg === "--extension" ? [process.argv[index + 1]] : []);
  appendFileSync(log, `sampling ${task} ${process.env.PI_WORKSPACE_TEMPLATE_SAMPLING ?? "(none)"} extensions=${JSON.stringify(extensions)} noExtensions=${process.argv.includes("--no-extensions")}\n`);
  appendFileSync(log, `mode ${task} ${json ? "json" : "text"}\n`);
}

process.on("SIGTERM", () => {
  if (log) appendFileSync(log, `cancel ${task} ${process.pid}\n`);
  process.exit(143);
});

if (json) {
  emit({ type: "session", version: 3, id: "fake-child", cwd: process.cwd() });
  emit({ type: "message_start", message: { role: "assistant", content: [] } });
  emit({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
  emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Working on the requested task." } });
  emit({ type: "tool_execution_start", toolCallId: "read-1", toolName: "read", args: { path: "sample.ts" } });
  if (log) appendFileSync(log, `live ${task}\n`);
}

setTimeout(() => {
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
    emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `result ${task}` }], stopReason: "stop" } });
    emit({ type: "agent_settled" });
  } else {
    process.stdout.write(`result ${task}\n`);
  }
  if (log) appendFileSync(log, `finish ${task} ${process.pid}\n`);
}, task.startsWith("slow:") ? 500 : 10);
