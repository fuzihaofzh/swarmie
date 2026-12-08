import type { IDisposable, IParser } from '@xterm/xterm';

/**
 * Historical clear-scrollback commands must not delete fetched older rows.
 *
 * Codex and Claude Code are deliberate exceptions. On a width change their
 * inline TUIs clear the old, hard-wrapped transcript and re-emit it from their
 * own semantic history at the new width. Swallowing that particular ED(3)
 * keeps the phone-width copy and then appends the desktop-width copy below it.
 * Recognize their exact synchronized resize-clear prelude and let only that
 * source-backed replacement through; an ordinary shell `clear` remains
 * suppressed while history is being rebuilt.
 */
export function preserveReplayedScrollback(
  parser: IParser,
  isReplaying: () => boolean,
  allowAgentResizeReflow: () => boolean = () => false,
): IDisposable {
  // Codex and Claude Code resize reflow emit this exact CSI sequence before ED(3):
  //   ?2026l  r  0m  H  2J  3J
  // Tracking parser tokens (rather than matching strings per write) keeps the
  // recognition correct when the PTY or replay writer splits the sequence at
  // any byte boundary.
  let agentResizeClearStep = 0;
  const scalar = (params: (number | number[])[], index = 0): number | undefined => {
    const value = params[index];
    return Array.isArray(value) ? value[0] : value;
  };
  const active = () => isReplaying() && allowAgentResizeReflow();
  const disposables: IDisposable[] = [];

  disposables.push(parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => {
    agentResizeClearStep = active() && scalar(params) === 2026 ? 1 : 0;
    return false;
  }));
  disposables.push(parser.registerCsiHandler({ final: 'r' }, (params) => {
    agentResizeClearStep = active() && agentResizeClearStep === 1 && scalar(params) === 0 ? 2 : 0;
    return false;
  }));
  disposables.push(parser.registerCsiHandler({ final: 'm' }, (params) => {
    agentResizeClearStep = active() && agentResizeClearStep === 2 && scalar(params) === 0 ? 3 : 0;
    return false;
  }));
  disposables.push(parser.registerCsiHandler({ final: 'H' }, (params) => {
    agentResizeClearStep = active() && agentResizeClearStep === 3 && scalar(params) === 0 ? 4 : 0;
    return false;
  }));
  disposables.push(parser.registerCsiHandler({ final: 'J' }, (params) => {
    const operation = scalar(params);
    if (!isReplaying()) {
      agentResizeClearStep = 0;
      return false;
    }
    if (operation === 2) {
      agentResizeClearStep = active() && agentResizeClearStep === 4 ? 5 : 0;
      return false;
    }
    if (operation === 3) {
      const isAgentResizeClear = active() && agentResizeClearStep === 5;
      agentResizeClearStep = 0;
      return !isAgentResizeClear;
    }
    agentResizeClearStep = 0;
    return false;
  }));

  return {
    dispose: () => {
      for (const disposable of disposables) disposable.dispose();
    },
  };
}

// Device query / report escape sequences.
//
// Replayed history contains the queries the running tool emitted over the
// session's lifetime — cursor-position reports (DSR), device attributes (DA),
// and OSC color queries that shell prompts like powerlevel10k fire on every
// render. When xterm re-parses replayed output it ANSWERS those queries, and
// we forward the answers into the live PTY — where an idle shell echoes them
// as garbage (";1R1;2c10;rgb:...") that piles up over reconnects.
//
// Strip the queries from REPLAYED output only so xterm never generates the
// stale answers. Live output is left untouched so interactive apps still get
// real responses. The patterns are pure ASCII (final byte n / c, or an OSC
// "?" payload) and never collide with UTF-8 continuation bytes (>= 0x80), so
// running this over a binary (latin1) string is safe.
const DSR_QUERY = /\x1b\[[?0-9;]*n/g; // ESC[6n cursor position, ESC[5n status
const DA_QUERY = /\x1b\[[?>=0-9;]*c/g; // ESC[c / ESC[>c device attributes
const OSC_COLOR_QUERY = /\x1b\][0-9;]*;\?(?:\x07|\x1b\\)/g; // OSC 10/11/4;n ";?" color queries
const ANSI_CONTROL = /\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[ -/]*[@-~]/g;
const NON_PRINTING_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

// Programs like claudemonitor often repaint a private status line with:
//   save cursor -> absolute row/col -> clear line -> write padded status -> restore cursor
// If they cached an older terminal width, a later web viewer with fewer cols
// will wrap that padded status line at the bottom and turn every repaint into
// scrollback. Keep those repaint blocks single-line in the browser renderer.
const SAVED_CURSOR_LINE_REDRAW =
  /((?:\x1b\[s|\x1b7)\x1b\[(\d+);1[Hf]\x1b\[2K)([\s\S]*?)((?:\x1b\[u|\x1b8))/g;

/** Remove device query/report sequences from a binary (latin1) string. */
export function stripDeviceQueries(binary: string): string {
  return binary
    .replace(DSR_QUERY, '')
    .replace(DA_QUERY, '')
    .replace(OSC_COLOR_QUERY, '');
}

// Alternate-screen switch sequences. Full-screen programs (tmux, vim, less,
// htop, man, …) enter the "alternate screen" buffer, which in xterm.js has NO
// scrollback — lines that scroll off its top are discarded, so the mouse wheel
// has nothing to reveal there (and xterm turns the wheel into arrow keys, which
// inside tmux cycles the shell's command history). Stripping these switches
// keeps such programs drawing in the NORMAL buffer instead, where scrolled-off
// lines fall into the 100k-line scrollback and the wheel scrolls back through
// them — the same effect as iTerm's "Save lines to scrollback in alternate
// screen mode". We CANNOT tell which program it is: it may be tmux on a remote
// host reached over ssh, and the byte stream only carries the generic switch,
// never the program identity. So — exactly like iTerm's option — this applies
// to EVERY full-screen app alike, not just tmux.
//
// Covers the three DECSET variants: 1049 (save-cursor + switch + clear), 1047
// (switch + clear), and the bare 47 (switch). Their matching reset (…l) forms
// are stripped too so a program's exit doesn't try to restore/clear the alt
// buffer — its final screen simply stays in the normal buffer's scrollback.
const ALT_SCREEN_TOGGLE = /\x1b\[\?(?:1049|1047|47)[hl]/g;
const ALT_SCREEN_TOGGLES = [
  '\x1b[?1049h',
  '\x1b[?1049l',
  '\x1b[?1047h',
  '\x1b[?1047l',
  '\x1b[?47h',
  '\x1b[?47l',
] as const;

/**
 * Remove alternate-screen switches so full-screen apps render into the normal
 * buffer and their scrolled-off lines land in xterm's scrollback (see above).
 */
export function stripAlternateScreen(binary: string): string {
  if (binary.indexOf('\x1b') === -1) return binary;
  return binary.replace(ALT_SCREEN_TOGGLE, '');
}

/**
 * Private DECSET mode the stream filter emits in place of an emulated
 * alternate-screen entry. Its CSI handler (installAlternateScreenSnapshot)
 * fires at exactly that parse position and records the normal screen as it
 * was, so the matching exit can paint it back. Not a mode any real terminal
 * or xterm.js defines, so without the handler it is a harmless no-op.
 */
export const ALT_SCREEN_SNAPSHOT_MODE = 31049;
const ALT_SCREEN_SNAPSHOT_ENTER = `\x1b[?${ALT_SCREEN_SNAPSHOT_MODE}h`;

interface SnapshotCell {
  getChars(): string;
  getWidth(): number;
  isBold(): number;
  isItalic(): number;
  isDim(): number;
  isUnderline(): number;
  isBlink(): number;
  isInverse(): number;
  isInvisible(): number;
  isStrikethrough(): number;
  isFgRGB(): boolean;
  isFgPalette(): boolean;
  isBgRGB(): boolean;
  isBgPalette(): boolean;
  getFgColor(): number;
  getBgColor(): number;
}

interface SnapshotBuffer {
  readonly type: string;
  readonly baseY: number;
  readonly cursorX: number;
  readonly cursorY: number;
  getLine(y: number): { getCell(x: number): SnapshotCell | undefined } | undefined;
}

export interface SnapshotTerminal {
  readonly cols: number;
  readonly rows: number;
  readonly buffer: { readonly active: SnapshotBuffer };
  readonly parser: IParser;
}

function colorSgr(rgb: boolean, palette: boolean, color: number, base: number): string {
  if (rgb) return `${base + 8};2;${(color >> 16) & 255};${(color >> 8) & 255};${color & 255}`;
  if (!palette) return `${base + 9}`;
  if (color < 8) return `${base + color}`;
  if (color < 16) return `${base + 60 + color - 8}`;
  return `${base + 8};5;${color}`;
}

function cellSgr(cell: SnapshotCell): string {
  const parts = ['0'];
  if (cell.isBold()) parts.push('1');
  if (cell.isDim()) parts.push('2');
  if (cell.isItalic()) parts.push('3');
  if (cell.isUnderline()) parts.push('4');
  if (cell.isBlink()) parts.push('5');
  if (cell.isInverse()) parts.push('7');
  if (cell.isInvisible()) parts.push('8');
  if (cell.isStrikethrough()) parts.push('9');
  if (cell.isFgRGB() || cell.isFgPalette()) parts.push(colorSgr(cell.isFgRGB(), cell.isFgPalette(), cell.getFgColor(), 30));
  if (cell.isBgRGB() || cell.isBgPalette()) parts.push(colorSgr(cell.isBgRGB(), cell.isBgPalette(), cell.getBgColor(), 40));
  return parts.join(';');
}

/**
 * Serialize the visible screen into bytes that repaint it exactly (text,
 * colors, attributes, cursor). Rows are addressed absolutely, so painting
 * never scrolls and never pushes anything into scrollback.
 */
export function serializeVisibleScreen(term: SnapshotTerminal): string {
  const buffer = term.buffer.active;
  let out = '\x1b[0m\x1b[H\x1b[2J';
  for (let y = 0; y < term.rows; y++) {
    const line = buffer.getLine(buffer.baseY + y);
    if (!line) continue;
    const cells: Array<{ chars: string; sgr: string }> = [];
    let last = -1;
    for (let x = 0; x < term.cols; x++) {
      const cell = line.getCell(x);
      if (!cell) break;
      if (cell.getWidth() === 0) continue; // trailing half of a wide glyph
      const sgr = cellSgr(cell);
      const chars = cell.getChars() || ' ';
      cells.push({ chars, sgr });
      if (chars !== ' ' || sgr !== '0') last = cells.length - 1;
    }
    if (last < 0) continue;
    out += `\x1b[${y + 1};1H`;
    let current = '0';
    for (let i = 0; i <= last; i++) {
      const { chars, sgr } = cells[i];
      if (sgr !== current) {
        out += `\x1b[${sgr}m`;
        current = sgr;
      }
      out += chars;
    }
    if (current !== '0') out += '\x1b[0m';
  }
  const cursorY = Math.min(Math.max(buffer.cursorY, 0), term.rows - 1);
  const cursorX = Math.min(Math.max(buffer.cursorX, 0), term.cols - 1);
  return `${out}\x1b[${cursorY + 1};${cursorX + 1}H`;
}

function toUtf8Binary(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return out;
}

/**
 * Stateful alternate-screen handling for a streamed terminal byte sequence.
 *
 * Enabled (the "keep full-screen output in scrollback" setting), a full-screen
 * app draws into the NORMAL buffer so its scrolled-off lines reach scrollback.
 * Merely deleting the switches, though, loses what the switch-back is for:
 * restoring the screen underneath. A transient overlay (AgentCruise's config
 * panel, a TUI that borrows the alternate screen while reflowing on resize)
 * then stays painted over the main screen forever. So the switches are
 * emulated instead, like iTerm's "save lines to scrollback in alternate
 * screen mode":
 *   - entry → snapshot the visible screen (via the parser hook, at the exact
 *     parse position), then clear it like 1049 would;
 *   - exit  → repaint the snapshot and its cursor.
 * An entry and exit arriving in the same chunk is a momentary switch with no
 * history worth keeping; those pass through so xterm's real alternate buffer
 * restores the screen itself.
 *
 * PTY and WebSocket chunk boundaries are arbitrary: `ESC[?1049h` can arrive as
 * `ESC[?10` followed by `49h`. Keep only a suffix that can still become one of
 * the toggles, then decide it when the next chunk arrives.
 */
export class AlternateScreenStreamFilter {
  private carry = '';
  /** Bytes that repaint the screen saved at the last emulated entry. */
  private restore: string | null = null;
  /** True between an emulated entry and its exit. */
  private emulating = false;

  write(binary: string, enabled = true): string {
    if (!enabled) {
      const out = this.carry + binary;
      this.carry = '';
      return out;
    }

    const combined = this.carry + binary;
    this.carry = '';
    let carryLength = 0;
    const max = Math.min(
      combined.length,
      Math.max(...ALT_SCREEN_TOGGLES.map((toggle) => toggle.length - 1)),
    );
    for (let length = max; length > 0; length--) {
      const suffix = combined.slice(-length);
      if (ALT_SCREEN_TOGGLES.some((toggle) => toggle.startsWith(suffix))) {
        carryLength = length;
        break;
      }
    }
    if (carryLength > 0) {
      this.carry = combined.slice(-carryLength);
    }
    const ready = carryLength > 0 ? combined.slice(0, -carryLength) : combined;
    return this.emulate(ready);
  }

  /** Called by the parser hook when an emulated entry is parsed. */
  captureSnapshot(term: SnapshotTerminal): void {
    if (term.buffer.active.type !== 'normal') return;
    // The filter runs on raw latin1 byte strings (before UTF-8 decoding), so
    // the repaint must be re-encoded to UTF-8 bytes to survive that decoder.
    this.restore = toUtf8Binary(serializeVisibleScreen(term));
  }

  reset(): void {
    this.carry = '';
    this.restore = null;
    this.emulating = false;
  }

  private emulate(data: string): string {
    if (data.indexOf('\x1b') === -1) return data;
    const toggles = [...data.matchAll(ALT_SCREEN_TOGGLE)];
    if (toggles.length === 0) return data;
    let out = '';
    let pos = 0;
    for (let i = 0; i < toggles.length; i++) {
      const match = toggles[i];
      const at = match.index ?? 0;
      out += data.slice(pos, at);
      pos = at + match[0].length;
      const entering = match[0].endsWith('h');
      if (entering) {
        if (this.emulating) continue; // already in an emulated screen
        const exit = toggles.slice(i + 1).find((m) => m[0].endsWith('l'));
        if (exit) {
          // Momentary switch: let xterm's real alternate buffer handle it.
          const exitEnd = (exit.index ?? 0) + exit[0].length;
          out += data.slice(at, exitEnd);
          pos = exitEnd;
          i = toggles.indexOf(exit);
          continue;
        }
        this.emulating = true;
        this.restore = null;
        out += `${ALT_SCREEN_SNAPSHOT_ENTER}\x1b[H\x1b[2J`;
      } else {
        if (this.emulating && this.restore !== null) out += this.restore;
        this.emulating = false;
        this.restore = null;
      }
    }
    return out + data.slice(pos);
  }
}

/**
 * Hook the parser so an emulated alternate-screen entry snapshots the screen
 * at its exact position in the stream (see AlternateScreenStreamFilter).
 */
export function installAlternateScreenSnapshot(
  term: SnapshotTerminal,
  filter: AlternateScreenStreamFilter,
): IDisposable {
  return term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => {
    if (params.length !== 1 || params[0] !== ALT_SCREEN_SNAPSHOT_MODE) return false;
    filter.captureSnapshot(term);
    return true;
  });
}

function visibleByteLength(binary: string): number {
  return binary
    .replace(ANSI_CONTROL, '')
    .replace(NON_PRINTING_CONTROL, '')
    .length;
}

/**
 * Prevent stale-width status-line redraws from wrapping in the browser xterm.
 *
 * This only touches save/absolute-line/clear/restore repaint blocks that would
 * overflow the current xterm viewport. The live PTY bytes remain unchanged.
 */
export function protectStatusLineRedraws(binary: string, cols: number, rows: number): string {
  if (!binary.includes('\x1b')) return binary;
  const width = Math.max(1, Math.floor(cols || 80));
  const height = Math.max(1, Math.floor(rows || 24));

  return binary.replace(SAVED_CURSOR_LINE_REDRAW, (match, prefix, rowText, body, restore) => {
    const row = Number(rowText);
    if (Number.isFinite(row) && row <= height && visibleByteLength(body) < width) {
      return match;
    }
    return `${prefix}\x1b[?7l${body}\x1b[?7h${restore}`;
  });
}
