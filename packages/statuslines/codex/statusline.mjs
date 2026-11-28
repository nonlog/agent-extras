import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const name = 'codex-statusline';
const uri = `ui://${name}/footer`;
const separator = '#5f5f5f';
const green = '#4ade80';
const gold = '#fbbf24';
const red = '#f87171';
const codexGreen = '#10a37f';

const brands = [
  [/deepseek/i, '\ue1ad', '#4d6bfe'],
  [/claude|opus|sonnet|haiku|anthropic/i, '\ue1a0', '#d97757'],
  [/gemini|google/i, '\ue1ae', '#4285f4'],
  [/grok|\bxai\b/i, '\ue1b1', '#c9c9d1'],
  [/glm|zhipu/i, '\ue1b7', '#3b6ef5'],
  [/muse/i, '\ue1b9', '#0082fb'],
  [/qwen/i, '\ue1b0', '#615ced'],
  [/kimi/i, '\ue1a6', '#1783ff'],
  [/gpt|openai|\bo[0-9]/i, '\ue1af', codexGreen],
  [/codex/i, '\ue1a1', codexGreen],
];
const effortColors = {
  none: '#6b7280', off: '#6b7280', dynamic: '#22d3ee', minimal: '#38bdf8', low: green,
  medium: gold, high: '#fb923c', xhigh: red, max: '#c084fc',
};

// Same marker order and Nerd Font glyphs as the Claude Code status line.
const runtimes = [
  ['\ue76f', 'bun.lock', 'bun.lockb'],
  ['\ue718', 'package.json', '.nvmrc', '.node-version'],
  ['\ue7a8', 'Cargo.toml'],
  ['\ue626', 'go.mod'],
  ['\ue73c', 'pyproject.toml', 'requirements.txt', 'setup.py', 'Pipfile', '.python-version'],
  ['\ue739', 'Gemfile', '.ruby-version'],
  ['\ue256', 'pom.xml', 'build.gradle', 'build.gradle.kts', '.java-version'],
  ['\ue755', 'Package.swift'],
  ['\ue634', 'build.gradle.kts', 'settings.gradle.kts'],
  ['\ue61d', 'CMakeLists.txt', 'Makefile'],
  ['\ue7fb', 'deno.json', 'deno.jsonc', 'deno.lock'],
  ['\ue73d', 'composer.json'],
  ['\ue777', 'stack.yaml', 'cabal.project'],
  ['\ue624', 'Project.toml', 'Manifest.toml'],
  ['\ue620', '.luarc.json', 'stylua.toml'],
  ['\ue62b', 'mix.exs'],
  ['\ue7b1', 'rebar.config', 'rebar.lock'],
  ['\ue6b4', 'gleam.toml'],
  ['\ue62f', 'shard.yml'],
  ['\ue7c0', 'pubspec.yaml'],
  ['\ue677', 'nim.cfg', 'config.nims'],
  ['\ue6a9', 'build.zig', 'build.zig.zon'],
  ['\ue67a', 'dune', 'dune-project'],
  ['\ue76a', 'deps.edn', 'project.clj'],
  ['\ue747', 'build.sbt'],
  ['\ue769', 'Makefile.PL', 'cpanfile'],
  ['\ue62c', 'elm.json'],
  ['\ue7b7', 'haxelib.json'],
  ['\ue1a5', 'main.tf', 'variables.tf', '.terraform'],
  ['\uf120', 'shell.nix', 'flake.nix'],
  ['\uf120', 'pixi.toml', 'pixi.lock'],
  ['\uf120', 'Pulumi.yaml', 'Pulumi.yml'],
  ['\uf120', 'template.typ'],
  ['\uf120', 'buf.yaml', 'buf.gen.yaml', 'buf.work.yaml'],
  ['\uf120', 'global.json', 'Directory.Build.props'],
];

const text = (color, value) => ({ type: 'text', props: { color, weight: 'bold' }, children: [value] });

function clean(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\p{Cc}\u2028\u2029]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 2048).toWellFormed();
}

function tokens(count) {
  if (!Number.isFinite(count) || count < 0) return '–';
  if (count < 1_000) return String(Math.round(count));
  if (count < 10_000) return `${(count / 1_000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1_000)}k`;
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  return `${Math.round(count / 1_000_000)}M`;
}

function pressureColor(percent) {
  if (percent <= 40) return green;
  const [from, to, fraction] = percent <= 70
    ? [green, gold, (percent - 40) / 30]
    : [gold, red, (percent - 70) / 30];
  const channels = [1, 3, 5].map((offset) => {
    const start = Number.parseInt(from.slice(offset, offset + 2), 16);
    const end = Number.parseInt(to.slice(offset, offset + 2), 16);
    return Math.round(start + (end - start) * fraction).toString(16).padStart(2, '0');
  });
  return `#${channels.join('')}`;
}

function contextLine(context) {
  const size = context?.context_window_size;
  const used = context?.used_tokens;
  const usageKnown = Number.isFinite(used) && used >= 0 && size > 0;
  const percent = usageKnown ? Math.min(100, 100 * used / size) : 0;
  const color = usageKnown ? pressureColor(percent) : separator;
  const counts = `${tokens(used)}/${tokens(size)}`;
  const filled = Math.round(percent * 16 / 100);
  return [text(color, '\uf1c0 '), text(separator, '['), text(color, '█'.repeat(filled)),
    text(separator, `${'▒'.repeat(16 - filled)}] `), text(color, counts)];
}

export function parseGitStatus(output) {
  const line = output.split(/\r?\n/, 1)[0];
  if (!line.startsWith('## ')) return null;
  const status = line.slice(3);
  const branch = status.startsWith('HEAD (no branch)') ? 'detached'
    : status.replace(/^(No commits yet on |Initial commit on )/, '').split(/\.\.\.| /, 1)[0];
  const tracking = /\[([^\]]+)\]$/.exec(status)?.[1] ?? '';
  return {
    branch,
    ahead: Number(/\bahead (\d+)/.exec(tracking)?.[1] ?? 0),
    behind: Number(/\bbehind (\d+)/.exec(tracking)?.[1] ?? 0),
  };
}

// Keep Git and filesystem latency out of Codex's one-second resource read budget.
let gitCache;
function gitStatus(cwd) {
  if (!path.isAbsolute(cwd)) return null;
  if (gitCache?.cwd === cwd && (gitCache.pending || Date.now() < gitCache.expires)) return gitCache.status;
  const entry = { cwd, status: gitCache?.cwd === cwd ? gitCache.status : null, pending: true };
  gitCache = entry;
  execFile('git', ['-C', cwd, '--no-optional-locks', 'status', '--porcelain=v1', '--branch', '-uno', '--ignore-submodules=all'],
    { encoding: 'utf8', timeout: 1500, windowsHide: true }, (error, output) => {
      const status = error ? null : parseGitStatus(output);
      if (status) {
        status.runtime = runtimes.find(([, ...markers]) =>
          markers.some((marker) => existsSync(path.join(cwd, marker))))?.[0];
        status.runtime ??= ['MESON_DEVENV', 'CONDA_DEFAULT_ENV', 'PIXI_ENVIRONMENT_NAME']
          .some((key) => process.env[key]) ? '\uf120' : undefined;
      }
      entry.status = status;
      entry.expires = Date.now() + 5_000;
      entry.pending = false;
    });
  return entry.status;
}

function gitLine({ branch, ahead, behind, runtime }) {
  const children = [text('#afff5f', `\ue725 ${clean(branch)}`)];
  const divergence = ahead && behind ? `↕${ahead}/${behind}` : ahead ? `↑${ahead}` : behind ? `↓${behind}` : '';
  if (divergence) children.push(text(separator, ' ['), text(behind ? gold : green, divergence), text(separator, ']'));
  if (runtime) children.push(text(green, ` ${runtime}`));
  return children;
}

export function render(state, git) {
  const thread = state?.thread;
  if (!thread) return null;
  const cwd = clean(thread.workspace?.cwd);
  // Codex can wrap even a single long path across rows; keep the end of deep paths visible.
  const pathChars = [...cwd];
  const cwdLabel = pathChars.length > 26 ? ['…', ...pathChars.slice(-25)].join('') : cwd;
  const model = thread.model ?? {};
  const modelName = clean(model.display_name) || clean(model.id) || 'Codex';
  const [, glyph, brandColor] = brands.find(([pattern]) => pattern.test(`${model.id ?? ''} ${modelName}`))
    ?? [null, '\u{f09d1}', '#9ca3af'];
  const effort = clean(model.reasoning_level);
  const level = effort.toLowerCase().replace(/[-_ ]/g, '');
  const effortKey = level === 'extrahigh' ? 'xhigh' : level;
  const effortColor = Object.hasOwn(effortColors, effortKey) ? effortColors[effortKey] : gold;
  const dirSeg = cwdLabel ? [text('#d7af00', `\uf07b ${cwdLabel}`)] : [];
  const modelSeg = [text(brandColor, `${glyph} ${modelName}`)];
  if (effort) modelSeg.push(text(effortColor, ` \uec10 ${effort}`));
  const context = thread.usage?.context;
  const ctxSeg = contextLine(context);
  const title = clean(thread.name);
  const titleSeg = title ? [text(codexGreen, `\ue1a1 ${title}`)] : [];
  const gitSeg = git?.branch ? gitLine(git) : [];
  // The MCP host may be separate from the TUI. Let Codex use its actual viewport.
  const wrap = (gap, children) => ({ type: 'row', props: { gap, wrap: 'wrap' }, children });
  const segment = (children) => children.length ? { type: 'text', children } : null;
  // A gap wider than the viewport keeps the two groups on separate rows.
  return wrap(65_535, [
    wrap(3, [segment(dirSeg), segment(modelSeg), segment(ctxSeg)]),
    titleSeg.length || gitSeg.length ? wrap(3, [segment(titleSeg), segment(gitSeg)]) : null,
  ]);
}

const tool = {
  name: 'statusline',
  title: 'Pi-style status line',
  description: 'Display the current Codex thread in the terminal footer.',
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true, openWorldHint: false },
  _meta: { 'openai/ui': { entrypoints: [{ type: 'statusline', resourceUri: uri }] } },
};

export function reply(request) {
  const id = request?.id ?? null;
  const result = (value) => ({ jsonrpc: '2.0', id, result: value });
  const error = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') return error(-32600, 'Invalid request');
  if (!Object.hasOwn(request, 'id')) return;

  const params = request.params;
  switch (request.method) {
    case 'initialize':
      return result({ protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name, version: '1.0.0' } });
    case 'ping': return result({});
    case 'tools/list': return result({ tools: [tool] });
    case 'tools/call':
      if (params?.name !== tool.name) return error(-32602, 'Unknown tool');
      return result({ content: [{ type: 'text', text: `The status line resource is ${uri}.` }] });
    case 'resources/list': return result({ resources: [{ name: 'footer', uri, mimeType: 'application/json' }] });
    case 'resources/templates/list': return result({ resourceTemplates: [] });
    case 'resources/read': {
      if (params?.uri !== uri) return error(-32602, 'Unknown resource');
      const state = params._meta?.['com.openai/codex-statusline-state'];
      const cwd = state?.thread?.workspace?.cwd;
      const git = typeof cwd === 'string' && !cwd.includes('\0') ? gitStatus(cwd) : null;
      return result({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(render(state, git)) }] });
    }
    default: return error(-32601, 'Method not found');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
      continue;
    }
    const response = reply(request);
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  }
}
