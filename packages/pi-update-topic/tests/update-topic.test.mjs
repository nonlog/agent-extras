import assert from "node:assert/strict";
import { test } from "bun:test";
import updateTopic from "../extensions/update-topic.ts";

test("registers update_topic, updates status, renders cleanly, and clears on agent_end", async () => {
  let registered = null;
  const handlers = {};
  updateTopic({
    registerTool(def) { registered = def; },
    on(event, fn) { handlers[event] = fn; },
  });
  assert.equal(registered?.name, "update_topic");

  let lastStatus = null;
  const ctx = { ui: { setStatus(k, v) { lastStatus = [k, v]; } } };
  const res = await registered.execute("tc-1", { title: "排查配置", summary: "正在检查设置文件。" }, undefined, undefined, ctx);
  assert.equal(res.content[0].text, "ok");
  assert.deepEqual(res.details, { title: "排查配置", summary: "正在检查设置文件。" });
  assert.deepEqual(lastStatus, ["topic", "排查配置"]);

  const lines = registered.renderCall({ title: "排查配置", summary: "正在检查设置文件。" }, { bold: (s) => `**${s}**` }).render();
  assert.equal(lines[0], "**排查配置**\n正在检查设置文件。");

  handlers.agent_end?.({}, ctx);
  assert.deepEqual(lastStatus, ["topic", undefined]);
});
