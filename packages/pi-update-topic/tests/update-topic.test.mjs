import assert from "node:assert/strict";
import { test } from "bun:test";
const visibleWidth = (s) => Bun.stringWidth(s);
import updateTopic from "../extensions/update-topic.ts";

function register(isOmp = false) {
  let registered = null;
  const handlers = {};
  updateTopic({
    ...(isOmp ? { pi: { getAgentDir: () => "/tmp/omp-agent" }, setLabel() {} } : {}),
    registerTool(def) { registered = def; },
    on(event, fn) { handlers[event] = fn; },
  });
  return { registered, handlers };
}

test("registers update_topic, updates status, renders cleanly, and clears on agent_end", async () => {
  const { registered, handlers } = register();
  assert.equal(registered?.name, "update_topic");
  assert.equal(registered?.intent, "omit");
  assert.equal(registered?.renderShell, "self");

  let lastStatus = null;
  const ctx = { ui: { setStatus(k, v) { lastStatus = [k, v]; } } };
  const res = await registered.execute("tc-1", { title: "排查配置", summary: "正在检查设置文件。" }, undefined, undefined, ctx);
  assert.equal(res.content[0].text, "ok");
  assert.deepEqual(res.details, { title: "排查配置", summary: "正在检查设置文件。" });
  assert.deepEqual(lastStatus, ["topic", "排查配置"]);

  const lines = registered.renderCall({ title: "排查配置", summary: "正在检查设置文件。" }, { bold: (s) => `**${s}**`, fg: (_c, s) => s }).render(80);
  assert.deepEqual(lines, ["▎ **排查配置**", "▎ 正在检查设置文件。"]);

  handlers.agent_end?.({}, ctx);
  assert.deepEqual(lastStatus, ["topic", undefined]);
});

test("long CJK summaries wrap within the render width", () => {
  const { registered } = register();
  const summary = "截图显示 cua-computer-use MCP 连接失败：cua-driver 守护进程运行在 Windows Session 0（非交互会话），先核对配置、驱动和会话状态。";
  const lines = registered.renderCall({ summary }, { bold: (s) => s }).render(40);
  assert.ok(lines.length > 1);
  for (const line of lines) assert.ok(visibleWidth(line) <= 40, `line too wide: ${visibleWidth(line)}`);
});

test("nudges when assistant emits plain prose alongside tool calls without update_topic", () => {
  const { handlers } = register();
  handlers.message_end?.({
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "清单已修正，正在验证。" },
        { type: "toolCall", name: "bash" },
      ],
    },
  });
  const res = handlers.tool_result?.({ toolName: "bash", content: [{ type: "text", text: "done" }] });
  assert.ok(res?.content?.some((p) => p.text?.includes("Do not output plain assistant text")));
  const res2 = handlers.tool_result?.({ toolName: "bash", content: [{ type: "text", text: "done2" }] });
  assert.equal(res2, undefined);
});

test("nudges only after 12 consecutive silent tool rounds without update_topic", () => {
  const { handlers } = register();
  for (let i = 0; i < 11; i++) {
    handlers.message_end?.({ message: { role: "assistant", content: [{ type: "toolCall", name: "read" }] } });
    assert.equal(handlers.tool_result?.({ toolName: "read", content: [] }), undefined);
  }
  handlers.message_end?.({ message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }] } });
  const res = handlers.tool_result?.({ toolName: "bash", content: [{ type: "text", text: "ok" }] });
  assert.ok(res?.content?.some((p) => p.text?.includes("12 consecutive silent tool rounds")));
});

test("OMP host injects strict <progress_reporting> block and delivers nudges via post-turn additionalContext", async () => {
  const { registered, handlers } = register(true);
  assert.equal(registered.renderCall, undefined);
  assert.equal(registered.renderResult, undefined);

  const startRes = await handlers.before_agent_start?.({ systemPrompt: ["base prompt"] });
  assert.equal(startRes?.systemPrompt?.length, 2);
  assert.ok(startRes.systemPrompt[1].includes("<progress_reporting>"));
  assert.ok(startRes.systemPrompt[1].includes("ZERO plain assistant text"));
  assert.equal(await handlers.before_agent_start?.({ systemPrompt: startRes.systemPrompt }), undefined);

  handlers.message_end?.({
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "找到线索了，继续读日志。" },
        { type: "toolCall", name: "eval" },
        { type: "toolCall", name: "read" },
      ],
    },
  });
  const tr1 = handlers.tool_result?.({ toolName: "eval", content: [{ type: "text", text: "eval-out" }] });
  assert.equal(tr1?.content, undefined);
  assert.ok(tr1?.additionalContext?.startsWith("<system-reminder>\n[RULE VIOLATION:"));
  assert.ok(tr1?.additionalContext?.includes("ZERO plain text blocks"));
  const tr2 = handlers.tool_result?.({ toolName: "read", content: [{ type: "text", text: "read-out" }] });
  assert.equal(tr2, undefined);
});

test("context hook strips leaked plain prose from prior tool-calling assistant turns without touching final replies", () => {
  const { handlers } = register(true);
  const cleanMessages = [
    { role: "user", content: [{ type: "text", text: "hi" }] },
    { role: "assistant", content: [{ type: "thinking", thinking: "plan" }, { type: "toolCall", name: "eval" }] },
    { role: "assistant", content: [{ type: "text", text: "Final answer." }] },
  ];
  assert.equal(handlers.context?.({ messages: cleanMessages }), undefined);

  const leakyMessages = [
    { role: "user", content: [{ type: "text", text: "check icons" }] },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "checking" },
        { type: "text", text: "找到了社区主流图标库，正在核对。" },
        { type: "toolCall", name: "ctx_execute" },
      ],
    },
    { role: "assistant", content: [{ type: "text", text: "全部完成。" }] },
  ];
  const res = handlers.context?.({ messages: leakyMessages });
  assert.ok(res?.messages);
  assert.deepEqual(
    res.messages[1].content.map((p) => p.type),
    ["thinking", "toolCall"],
  );
  assert.equal(res.messages[2].content[0].text, "全部完成。");
  // Original array is not mutated in place
  assert.equal(leakyMessages[1].content.length, 3);
});