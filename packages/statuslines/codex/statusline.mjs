import { execFile, spawn } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { WriteStream } from 'node:tty';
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
  [/kimi/i, '\u{F30DD}', '#1783ff'],
  [/gpt|openai|\bo[0-9]/i, '\ue1af', codexGreen],
  [/codex/i, '\ue1a1', codexGreen],
  [/minimax/i, '\ue1bc', '#f23f5d'],
  [/mimo|xiaomi/i, '\ue1bd', '#ff6900'],
  [/mistral|mixtral|codestral|devstral/i, '\u{f30da}', '#ff7000'],
  [/llama|\bmeta\b/i, '\u{f30d4}', '#0082fb'],
  [/doubao|bytedance/i, '\u{f306b}', '#3370ff'],
  [/hunyuan/i, '\u{f309a}', '#0052d9'],
  [/stepfun|\bstep[-_]/i, '\u{f312d}', '#3b82f6'],
  [/nvidia|nemotron/i, '\u{f30ee}', '#76b900'],
  [/perplexity|sonar/i, '\u{f30fd}', '#20b8cd'],
  [/cohere|command-[ra]/i, '\u{f304c}', '#39594d'],
  [/ollama/i, '\u{f30f0}', '#e5e7eb'],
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

function segmentWidth(parts) {
  let width = 0;
  // shortcut: approximate uncommon grapheme widths; use a terminal-width library if exact widths are required.
  const wide = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u;
  for (const part of parts) {
    for (const ch of part.children[0]) {
      if (!/\p{Mark}/u.test(ch)) width += wide.test(ch) ? 2 : 1;
    }
  }
  return width;
}

export function render(state, git, columns = 0) {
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
  const main = [dirSeg, modelSeg, ctxSeg].filter((parts) => parts.length);
  const details = [titleSeg, gitSeg].filter((parts) => parts.length);
  if (columns > 0) {
    const width = Math.max(1, columns - 4);
    const join = (parts) => parts.flatMap((part, i) => i ? [text(separator, ' | '), ...part] : part);
    const primary = join(main);
    const secondary = join(details);
    let lines = [primary, secondary];
    if (segmentWidth(primary) > width) lines = [...main, ...details];
    else if (segmentWidth(secondary) > width) lines = [primary, ...details];
    return { type: 'text', children: lines.filter((parts) => parts.length)
      .flatMap((parts, i) => i ? ['\n', ...parts] : parts) };
  }

  // Remote or detached MCP hosts have no reliable viewport; let the TUI wrap the segments.
  const wrap = (gap, children) => ({ type: 'row', props: { gap, wrap: 'wrap' }, children });
  const wrapGroup = (parts) => wrap(3, parts.map((children) => ({ type: 'text', children })));
  // A gap wider than the viewport keeps the two groups on separate rows.
  return wrap(65_535, [wrapGroup(main), details.length ? wrapGroup(details) : null]);
}

const tool = {
  name: 'statusline',
  title: 'Pi-style status line',
  description: 'Display the current Codex thread in the terminal footer.',
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true, openWorldHint: false },
  _meta: { 'openai/ui': { entrypoints: [{ type: 'statusline', resourceUri: uri }] } },
};

export function reply(request, columns = 0) {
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
      return result({ contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(render(state, git, columns)) }] });
    }
    default: return error(-32601, 'Method not found');
  }
}

// The Windows MCP process can have its own hidden console. Read its Codex parent's viewport.
const consoleProbe = String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$target = [uint32]$env:CODEX_STATUSLINE_TUI_PID
$parent = Get-CimInstance Win32_Process -Filter "ProcessId=$target"
if ($parent.Name -ne 'codex.exe' -or !$parent.CommandLine -or $parent.CommandLine -match '(?:^|\s)app-server(?:\s|$)') { exit }
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class StatuslineConsole {
  [StructLayout(LayoutKind.Sequential)] struct COORD { public short X,Y; }
  [StructLayout(LayoutKind.Sequential)] struct SMALL_RECT { public short Left,Top,Right,Bottom; }
  [StructLayout(LayoutKind.Sequential)] struct INFO { public COORD Size,CursorPosition; public ushort Attributes; public SMALL_RECT Window; public COORD MaximumWindowSize; }
  [DllImport("kernel32.dll")] static extern bool FreeConsole();
  [DllImport("kernel32.dll")] static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateFile(string name,uint access,uint share,IntPtr sa,uint mode,uint flags,IntPtr template);
  [DllImport("kernel32.dll")] static extern bool GetConsoleScreenBufferInfo(IntPtr handle,out INFO info);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  public static int Width(uint pid) {
    FreeConsole();
    if (!AttachConsole(pid)) return 0;
    IntPtr h = CreateFile("CONOUT$",0x80000000,3,IntPtr.Zero,3,0,IntPtr.Zero);
    try { INFO i; return GetConsoleScreenBufferInfo(h,out i) ? i.Window.Right-i.Window.Left+1 : 0; }
    finally { if (h.ToInt64()!=-1) CloseHandle(h); FreeConsole(); }
  }
}
'@
[Console]::WriteLine('ready')
while ($null -ne [Console]::ReadLine()) {
  [Console]::WriteLine([StatuslineConsole]::Width($target))
}`;

function terminalWidth() {
  if (process.platform !== 'win32') {
    return {
      read() {
        let fd;
        let stream;
        try {
          fd = openSync('/dev/tty', 'r+');
          stream = new WriteStream(fd);
          return stream.columns || 0;
        } catch {
          return 0;
        } finally {
          if (stream) stream.destroy();
          else if (fd !== undefined) closeSync(fd);
        }
      },
    };
  }

  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32',
    'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(consoleProbe, 'utf16le').toString('base64')], {
    env: { ...process.env, CODEX_STATUSLINE_TUI_PID: String(process.ppid) },
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  let ready = false;
  let pending;
  const unavailable = () => {
    ready = false;
    pending?.(0);
  };
  child.on('error', unavailable);
  child.on('close', unavailable);
  child.stdin.on('error', unavailable);
  createInterface({ input: child.stdout }).on('line', (line) => {
    if (line === 'ready') ready = true;
    else pending?.(Number(line) || 0);
  });
  return {
    read() {
      if (!ready || pending) return 0;
      return new Promise((resolve) => {
        const timeout = setTimeout(() => resolve(0), 150);
        pending = (cols) => {
          clearTimeout(timeout);
          pending = undefined;
          resolve(cols);
        };
        child.stdin.write('\n');
      });
    },
    close: () => child.kill(),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let width;
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
      continue;
    }
    const readsFooter = request?.method === 'resources/read' && request.params?.uri === uri;
    if (readsFooter) width ??= terminalWidth();
    const response = reply(request, readsFooter ? await width.read() : 0);
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  }
  width?.close?.();
}
