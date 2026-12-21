/**
 * Coalesce Pi's synchronized TUI frame and its immediate cursor-position write
 * into a single atomic terminal write, while NEVER leaving a frame waiting for
 * a future key, timer, or render.
 *
 * Previously (v2), the frame body was written immediately and only `CSI ?2026l`
 * was deferred. On Windows ConPTY, splitting the frame body and the follow-up
 * `positionHardwareCursor()` write into separate `WriteFile()` calls lets ConPTY
 * expose the intermediate cursor position (e.g. the end of the redrawn working
 * row or editor border), causing Windows/Tern IME pinyin preedit overlays to
 * jump to the top-right of the editor and flicker on every spinner tick.
 *
 * Buffering the synchronized frame chunks (up to MAX_BUFFERED_BYTES) until the
 * synchronous cursor move (or cursorless hide/microtask) emits the entire frame
 * + cursor move + `CSI ?2026l` in one atomic write.
 */
export const SYNC_OUTPUT_BEGIN = "\x1b[?2026h";
export const SYNC_OUTPUT_END = "\x1b[?2026l";
export const TERMINAL_WRITE_STATE = Symbol.for("pi-bar-cursor.terminal-write-state");
const ORDERING_VERSION = 3;
const MAX_BUFFERED_BYTES = 512 * 1024;

export type TerminalLike = {
  write: (data: string) => void;
  hideCursor?: () => void;
};

export type TerminalWriteState = {
  owner: { active: boolean };
  originalWrite: (data: string) => void;
  originalHideCursor?: () => void;
  pendingChunks: string[];
  pendingBytes: number;
  inSyncFrame: boolean;
  pendingSyncEnd: string;
  flushScheduled?: boolean;
  orderingVersion?: number;
};

function clearBuffer(state: TerminalWriteState): string {
  const buffered = state.pendingChunks.length ? state.pendingChunks.join("") : "";
  state.pendingChunks = [];
  state.pendingBytes = 0;
  state.inSyncFrame = false;
  return buffered;
}

export function flushPendingWrite(state: TerminalWriteState, trailing = ""): void {
  const buffered = clearBuffer(state);
  const pendingEnd = state.pendingSyncEnd;
  state.pendingSyncEnd = "";
  const combined = buffered + trailing + pendingEnd;
  if (combined) state.originalWrite(combined);
}

function scheduleFlush(state: TerminalWriteState): void {
  if (state.flushScheduled) return;
  state.flushScheduled = true;
  queueMicrotask(() => {
    state.flushScheduled = false;
    flushPendingWrite(state);
  });
}

function writeOrdered(state: TerminalWriteState, data: string): void {
  if (!state.owner.active) {
    if (state.pendingChunks.length || state.pendingSyncEnd) {
      flushPendingWrite(state);
    }
    state.originalWrite(data);
    return;
  }

  if (state.pendingSyncEnd) {
    if (data.includes(SYNC_OUTPUT_BEGIN)) {
      // A second render may occur synchronously. Its opening frame marker is
      // not a cursor position command: finish the previous frame first.
      flushPendingWrite(state);
    } else {
      // Pi's positionHardwareCursor() reaches this path in the same call stack
      // as rendering. Emit frame body + cursor move + sync end in ONE atomic write.
      flushPendingWrite(state, data);
      return;
    }
  }

  if (data.endsWith(SYNC_OUTPUT_END)) {
    const body = data.slice(0, -SYNC_OUTPUT_END.length);
    if (body) {
      state.pendingChunks.push(body);
      state.pendingBytes += body.length;
    }
    state.inSyncFrame = false;
    state.pendingSyncEnd = SYNC_OUTPUT_END;
    scheduleFlush(state);
    return;
  }

  if (state.inSyncFrame || data.includes(SYNC_OUTPUT_BEGIN)) {
    state.inSyncFrame = true;
    state.pendingChunks.push(data);
    state.pendingBytes += data.length;
    if (state.pendingBytes > MAX_BUFFERED_BYTES) {
      // Very large frame (e.g. Kitty image payload): flush buffered chunks now
      // instead of holding unbounded memory.
      const buffered = clearBuffer(state);
      state.inSyncFrame = true;
      if (buffered) state.originalWrite(buffered);
    } else {
      scheduleFlush(state);
    }
    return;
  }

  state.originalWrite(data);
}

/** Reuse the original writer and shared symbol across Pi /reload operations. */
export function installOrderedWriter(terminal: TerminalLike, owner: { active: boolean }): TerminalWriteState {
  const holder = terminal as TerminalLike & Record<PropertyKey, unknown>;
  let state = holder[TERMINAL_WRITE_STATE] as TerminalWriteState | undefined;
  if (state) {
    state.owner = owner;
    state.pendingChunks ??= [];
    state.pendingBytes ??= 0;
    state.inSyncFrame ??= false;
    if (state.orderingVersion === ORDERING_VERSION) return state;
    // Upgrade a live older wrapper instead of retaining its previous closure.
    flushPendingWrite(state);
  } else {
    state = {
      owner,
      originalWrite: terminal.write.bind(terminal),
      originalHideCursor: typeof terminal.hideCursor === "function" ? terminal.hideCursor.bind(terminal) : undefined,
      pendingChunks: [],
      pendingBytes: 0,
      inSyncFrame: false,
      pendingSyncEnd: "",
    };
    Object.defineProperty(holder, TERMINAL_WRITE_STATE, {
      configurable: false, enumerable: false, writable: false, value: state,
    });
  }
  state.orderingVersion = ORDERING_VERSION;
  state.flushScheduled = false;
  const current = state;
  terminal.write = (data: string): void => writeOrdered(current, data);
  if (typeof current.originalHideCursor === "function") {
    terminal.hideCursor = (): void => {
      if (current.owner.active && current.pendingSyncEnd) {
        flushPendingWrite(current, "\x1b[?25l");
        return;
      }
      current.originalHideCursor!();
    };
  }
  return state;
}
