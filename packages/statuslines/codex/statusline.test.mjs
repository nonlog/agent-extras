import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseGitStatus, render, reply } from './statusline.mjs';

function plain(node) {
  return typeof node === 'string' ? node : node?.children.map(plain).join('') ?? '';
}

const thread = {
  name: '检查状态栏\n测试',
  workspace: { cwd: 'D:\\Workspace\\General' },
  model: { id: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', reasoning_level: 'high' },
  usage: { context: { used_tokens: 148_000, context_window_size: 400_000 } },
};

test('groups the desktop rows into segments that Codex can wrap independently', () => {
  const git = { ...parseGitStatus('## main...origin/main [ahead 1, behind 2]\r\n'), runtime: '\ue718' };
  const tree = render({ thread }, git);
  assert.equal(tree.props.wrap, 'wrap');
  assert.ok(tree.props.gap > 200);
  const [main, details] = tree.children;
  assert.deepEqual(main.props, { gap: 3, wrap: 'wrap' });
  assert.deepEqual(main.children.map(plain), [
    '\uf07b D:\\Workspace\\General',
    '\ue1af GPT-6.2 Sol \uec10 high',
    '\uf1c0 [██████▒▒▒▒▒▒▒▒▒▒] 148k/400k',
  ]);
  assert.deepEqual(details.children.map(plain), ['\ue1a1 检查状态栏 测试', '\ue725 main [↕1/2] \ue718']);
  assert.equal(main.children[2].children.find((node) => plain(node) === '██████').props.color, '#4ade80');
  const longPath = { ...thread, workspace: { cwd: 'D:\\Workspace\\Very-Long-Parent-Directory\\General' } };
  assert.match(plain(render({ thread: longPath }, git).children[0].children[0]), /^\uf07b ….*\\General$/u);
});

test('uses pipes inline, removes them on rows that split, and restores them after resize', () => {
  const git = { branch: 'main' };
  const wide = plain(render({ thread }, git, 148));
  assert.equal(wide.split('\n').length, 2);
  assert.deepEqual(wide.split('\n').map((line) => line.split(' | ').length), [3, 2]);

  const narrow = plain(render({ thread }, git, 39));
  assert.deepEqual(narrow.split('\n'), [
    '\uf07b D:\\Workspace\\General',
    '\ue1af GPT-6.2 Sol \uec10 high',
    '\uf1c0 [██████▒▒▒▒▒▒▒▒▒▒] 148k/400k',
    '\ue1a1 检查状态栏 测试',
    '\ue725 main',
  ]);
  const longTitle = { ...thread, name: '双宽'.repeat(20) };
  const partial = plain(render({ thread: longTitle }, git, 88)).split('\n');
  assert.deepEqual(partial.map((line) => line.split(' | ').length), [3, 1, 1]);
  assert.equal(plain(render({ thread }, git, 148)), wide);
});

test('discovers the footer and handles a fresh thread without usage or a title', () => {
  const request = (method, params) => reply({ jsonrpc: '2.0', id: 1, method, params });
  const [tool] = request('tools/list').result.tools;
  const [{ resourceUri }] = tool._meta['openai/ui'].entrypoints;
  const [resource] = request('resources/read', {
    uri: resourceUri,
    _meta: { 'com.openai/codex-statusline-state': { thread: { model: thread.model } } },
  }).result.contents;
  assert.equal(resource.mimeType, 'application/json');
  const [main, details] = JSON.parse(resource.text).children;
  assert.deepEqual(main.children.map(plain), [
    '\ue1af GPT-6.2 Sol \uec10 high', '\uf1c0 [▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒▒] –/–',
  ]);
  assert.equal(details, null);
  assert.equal(request('resources/read', { uri: 'ui://unrelated' }).error.code, -32602);
  assert.equal(parseGitStatus('## No commits yet on main').branch, 'main');
  assert.equal(parseGitStatus('## HEAD (no branch)').branch, 'detached');
});
