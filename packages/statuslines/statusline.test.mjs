import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

for (const agent of ['claude-code', 'droid']) {
  test(`${agent} switches between the two-row and mobile layouts`, (t) => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'statusline-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    assert.equal(spawnSync('git', ['init', '-q', '-b', 'mobile-test'], { cwd }).status, 0);
    const transcript_path = path.join(cwd, 'transcript.jsonl');
    const title = '移动端\n'.concat('测试'.repeat(10));
    writeFileSync(transcript_path, JSON.stringify(agent === 'droid'
      ? { type: 'session_start', title } : { type: 'custom-title', customTitle: title }));
    const input = JSON.stringify({
      cwd, transcript_path,
      model: { id: 'fixture-model', display_name: 'Fixture model', reasoning_effort: 'high' },
      effort: { level: 'high' },
      context_window: { context_window_size: 400_000, used_percentage: 37 },
      context: { token_limit: 400_000, last_call_compaction_tokens: 148_000 },
    });
    const script = path.join(cwd, 'statusline.cjs');
    copyFileSync(fileURLToPath(new URL(`./${agent}/statusline.js`, import.meta.url)), script);
    const render = (columns, payload = input) => {
      const run = spawnSync(process.execPath, [script], {
        input: payload, encoding: 'utf8', env: { ...process.env, COLUMNS: String(columns) },
      });
      assert.equal(run.status, 0, run.stderr);
      return stripVTControlCharacters(run.stdout).trim().split('\n');
    };
    const wide = render(240);
    assert.equal(wide.length, 2);
    assert.match(wide[0], / \| .*Fixture model.* \| .*148k\/400k/u);
    assert.match(wide[1], /移动端 测试.* \| .*mobile-test/u);
    const phone = render(36);
    assert.equal(phone.length, 5);
    assert.doesNotMatch(phone.join('\n'), /\|/u);
    assert.ok(phone[0].endsWith(path.basename(cwd)));
    assert.match(phone[1], /Fixture model.*high/u);
    assert.match(phone[2], /\[[█▒]{16}\] 148k\/400k/u);
    assert.match(phone[3], /移动端 测试.*…$/u);
    assert.match(phone[4], /mobile-test/u);
    const tiny = render(17);
    assert.match(tiny[2], /148k\/400k/u);
    assert.doesNotMatch(tiny[2], /\[/u);

    if (agent === 'claude-code') {
      const fresh = JSON.stringify({
        ...JSON.parse(input), session_name: '新会话',
        context_window: { context_window_size: 1_000_000, current_usage: null, used_percentage: null, total_input_tokens: 0 },
      });
      const narrow = render(50, fresh);
      assert.equal(narrow.length, 4);
      assert.ok(narrow[0].endsWith(path.basename(cwd)));
      assert.match(narrow[1], /Fixture model.*high/u);
      assert.match(narrow[2], /\[▒{16}\] 0\/1M/u);
      assert.match(narrow[3], /新会话 \| .*mobile-test/u);
      const desktop = render(240, fresh);
      assert.equal(desktop.length, 2);
      assert.match(desktop[0], /Fixture model.* \| .*0\/1M/u);
      assert.equal(desktop[1], narrow[3]);
    }
  });
}
