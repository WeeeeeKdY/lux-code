/**
 * `toReplayUpdates` 的边界：单条工具输出截断（64 KB）+ 失败消息 → notice。
 *
 *   node test/replay-truncate.test.mjs
 */

import assert from "node:assert/strict";
import { REPLAY_TOOL_OUTPUT_LIMIT, toReplayUpdates } from "../bin/runtime/acp-agent.js";

const big = "x".repeat(REPLAY_TOOL_OUTPUT_LIMIT + 5000);
const updates = toReplayUpdates([
  {
    role: "assistant",
    content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "cat big" } }],
  },
  { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: big }], isError: false },
  { role: "assistant", content: [], stopReason: "error", errorMessage: "500: boom" },
]);

const result = updates.find((u) => u.sessionUpdate === "tool_call_update");
assert.ok(result, "要有 tool_call_update");
assert.ok(result.rawOutput.length < REPLAY_TOOL_OUTPUT_LIMIT + 200, `没截断：${result.rawOutput.length}`);
assert.ok(result.rawOutput.includes("已截断"), "要留截断记号");
assert.equal(result._meta?.lux?.truncated, true);
assert.equal(result._meta?.lux?.length, big.length);

// 取消（stopReason="aborted"）不是失败：不能重放成 notice
const abortedUpdates = toReplayUpdates([
  { role: "assistant", content: [], stopReason: "aborted", errorMessage: "Request was aborted" },
]);
assert.equal(abortedUpdates.filter((u) => u.sessionUpdate === "notice").length, 0, "取消不该出 notice");

const notice = updates.find((u) => u.sessionUpdate === "notice");
assert.ok(notice, "失败消息要重放成 notice");
assert.equal(notice.severity, "error");
assert.equal(notice.description, "500: boom");

console.log("✅ 重放截断 + 失败 notice 通过");
