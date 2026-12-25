import pkg from '@xterm/headless';

const { Terminal } = pkg;

const DEFAULT_SCROLLBACK = 200;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const MIN_COLS = 20;
const MIN_ROWS = 5;
const MAX_COLS = 1000;
const MAX_ROWS = 300;
const WRITE_CHUNK_SIZE = 64 * 1024;

interface HeadlessWriteBuffer {
  writeSync(data: string): void;
}

interface HeadlessCore {
  _writeBuffer: HeadlessWriteBuffer;
}

interface HeadlessTerminal {
  rows: number;
  cols: number;
  buffer: { active: HeadlessBuffer };
  modes: { bracketedPasteMode: boolean };
  resize(cols: number, rows: number): void;
  dispose(): void;
  write(data: string, cb?: () => void): void;
  /**
   * Private xterm internals — exposed in the bundled JS even though they're
   * not in the public `.d.ts`. We reach through `_core._writeBuffer.writeSync`
   * because the public `write()` is async (queued via setTimeout) and we
   * need the screen reflected before sampling in `handleActivityDetection`.
   * `Terminal.writeSync` is a thin wrapper around the same call but logs an
   * "unreliable" warning we don't want, so we use the underlying buffer
   * directly.
   */
  _core: HeadlessCore;
}

interface HeadlessBuffer {
  length: number;
  viewportY: number;
  baseY: number;
  getLine(y: number): { translateToString(trimRight?: boolean): string; isWrapped?: boolean } | undefined;
}

/** Agents draw placeholders and suggestions dimmed; drop them to leave typed text. */
interface DimLine {
  length: number;
  getCell(x: number): { getChars(): string; getWidth(): number; isDim(): number } | undefined;
}

function undimmedText(line: DimLine): string {
  let text = '';
  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x);
    if (cell && cell.getWidth() > 0) text += cell.isDim() ? ' ' : cell.getChars() || ' ';
  }
  return text.trimEnd();
}

/**
 * Server-side headless terminal that mirrors what the user sees on screen.
 * The detection layer reads from the rendered screen instead of trying to
 * strip ANSI from raw PTY chunks — that's the source of truth for "is the
 * prompt currently visible" once you account for cursor-positioned redraws,
 * alt buffers, animations, and chunk fragmentation.
 *
 * Uses xterm's internal writeSync so detection can read the screen
 * synchronously after a write (the public write() is async via setTimeout).
 */
export class HeadlessScreen {
  private term: HeadlessTerminal;
  private _cols: number;
  private _rows: number;
  // Recent resizes and xterm-crash resets, for the debug screen endpoint: a
  // mirror that silently reset (xterm throws on some alt-screen + resize
  // sequences) or a resize the app never answered explains most desyncs.
  private _history: string[] = [];

  private note(entry: string): void {
    this._history.push(`${new Date().toISOString().slice(11, 23)} ${entry}`);
    if (this._history.length > 30) this._history.shift();
  }

  constructor(cols: number, rows: number) {
    this._cols = normalizeDimension(cols, MIN_COLS, MAX_COLS, DEFAULT_COLS);
    this._rows = normalizeDimension(rows, MIN_ROWS, MAX_ROWS, DEFAULT_ROWS);
    this.term = this.createTerminal();
  }

  private createTerminal(): HeadlessTerminal {
    return new (Terminal as unknown as new (opts: Record<string, unknown>) => HeadlessTerminal)({
      cols: this._cols,
      rows: this._rows,
      scrollback: DEFAULT_SCROLLBACK,
      allowProposedApi: true,
    });
  }

  private resetTerminal(): void {
    this.note('reset after xterm error');
    try {
      this.term?.dispose();
    } catch {
      // Best-effort cleanup after xterm entered a bad internal state.
    }
    this.term = this.createTerminal();
  }

  write(chunk: string): void {
    if (!chunk) return;
    for (let offset = 0; offset < chunk.length; offset += WRITE_CHUNK_SIZE) {
      this.writeChunk(chunk.slice(offset, offset + WRITE_CHUNK_SIZE));
    }
  }

  private writeChunk(chunk: string): void {
    try {
      this.writeUnsafe(chunk);
    } catch {
      this.resetTerminal();
      try {
        this.writeUnsafe(chunk);
      } catch {
        this.resetTerminal();
      }
    }
  }

  private writeUnsafe(chunk: string): void {
    // Sync write so the buffer reflects this chunk before we return —
    // detection samples the screen on the same tick.
    const wb = this.term._core?._writeBuffer;
    if (wb && typeof wb.writeSync === 'function') {
      wb.writeSync(chunk);
    } else {
      this.term.write(chunk);
    }
  }

  resize(cols: number, rows: number): void {
    const c = normalizeDimension(cols, MIN_COLS, MAX_COLS, this._cols);
    const r = normalizeDimension(rows, MIN_ROWS, MAX_ROWS, this._rows);
    if (c === this._cols && r === this._rows) return;
    this.note(`resize ${this._cols}x${this._rows} -> ${c}x${r}`);
    this._cols = c;
    this._rows = r;
    try {
      this.term.resize(c, r);
    } catch {
      this.resetTerminal();
    }
  }

  /**
   * Text currently visible on screen — the rows of the active buffer (which
   * could be the normal or alt buffer). One line per row, joined by '\n'.
   * Trailing whitespace is trimmed per line.
   */
  getViewportText(): string {
    try {
      const buf = this.term.buffer.active;
      const top = buf.viewportY;
      const out: string[] = [];
      for (let i = 0; i < this._rows; i++) {
        const line = buf.getLine(top + i);
        out.push(line ? line.translateToString(true) : '');
      }
      return out.join('\n');
    } catch {
      this.resetTerminal();
      return '';
    }
  }

  /**
   * Viewport text plus up to `extraScrollback` rows above it — useful when
   * a prompt has scrolled slightly out of view but is still relevant. Capped
   * to whatever the scrollback buffer retains.
   */
  getRecentText(extraScrollback = 20, skipDim = false): string {
    try {
      const buf = this.term.buffer.active;
      const top = Math.max(0, buf.viewportY - extraScrollback);
      const bottom = Math.min(buf.length, buf.viewportY + this._rows);
      const out: string[] = [];
      for (let i = top; i < bottom; i++) {
        const line = buf.getLine(i);
        const text = !line ? '' : skipDim ? undimmedText(line as unknown as DimLine) : line.translateToString(true);
        // A row the terminal wrapped is a continuation of the row above, not a
        // new line. Detection regexes use '.', which never matches '\n', so a
        // status line like "Working… (23s · esc to interrupt)" would stop
        // matching purely because the terminal was narrow. Rejoin it.
        if (line?.isWrapped && out.length > 0) {
          out[out.length - 1] += text;
        } else {
          out.push(text);
        }
      }
      return out.join('\n');
    } catch {
      this.resetTerminal();
      return '';
    }
  }

  /**
   * Escape sequence that repaints the visible screen exactly as this mirror
   * has it: every row via absolute CUP + SGR runs, then the cursor position.
   * Used after a resync tail — a tail that starts mid-stream cannot rebuild a
   * TUI that only redraws changed cells, and a same-size resize sends no
   * SIGWINCH (the kernel skips it), so the app would never repaint on its own.
   * Never scrolls (absolute positioning, trailing blanks erased with EL), so
   * the viewer's scrollback is untouched. Buffer-agnostic: paints the active
   * buffer's rows without alt-screen toggles.
   *
   * Also restores the scroll region (DECSTBM): the resync prefix's DECSTR
   * resets it to full screen, and the tail rarely still holds the app's own
   * DECSTBM. A wrapper that pins a status line on the bottom row (AgentCruise
   * sets 1..rows-1) then loses it in the viewer: the inner TUI's "newline at
   * my last row" scrolls the status row too, the viewer drifts one row from
   * the app's screen model, and every later absolute redraw lands off by one
   * (duplicated footers / lines).
   */
  serializeViewport(): string {
    try {
      const buffers = this.term.buffer as unknown as { active: PaintBuffer; normal: PaintBuffer };
      const active = buffers.active;
      let out = '';
      if (active.type === 'alternate') {
        // The app is on the alternate screen (a full-screen TUI, AgentCruise's
        // config panel, OMP's resize borrow). A repaint of only the visible
        // rows would leave the viewer without the screen underneath: its
        // alternate-screen emulation (keep-in-scrollback mode) lost its
        // snapshot on the resync, so the app's later exit had nothing to paint
        // back and the overlay stayed on screen until the next full reload.
        // Paint the normal screen first, then enter the alternate screen and
        // paint that: the viewer snapshots the right screen for the exit
        // (emulated), or holds both buffers like the mirror does (real).
        out += '\x1b[?1049l' + this.paintRows(buffers.normal);
        out += `\x1b[${buffers.normal.cursorY + 1};${buffers.normal.cursorX + 1}H`;
        out += '\x1b[?1049h';
      } else {
        // Leave an alternate screen the viewer still believes is active (its
        // exit fell into the resync gap), so the next entry snapshots afresh.
        out += '\x1b[?1049l';
      }
      out += this.paintRows(active);
      // DECSTBM homes the cursor, so it goes before the final CUP.
      const region = this.scrollRegion();
      out += region ? `\x1b[${region.top + 1};${region.bottom + 1}r` : '\x1b[r';
      out += `\x1b[${active.cursorY + 1};${active.cursorX + 1}H`;
      return out;
    } catch {
      return '';
    }
  }

  /** Every visible row of `buf` via absolute CUP + SGR runs, trailing blanks erased with EL. */
  private paintRows(buf: PaintBuffer): string {
    const cell = buf.getNullCell();
    let out = '\x1b[0m';
    for (let row = 0; row < this._rows; row++) {
      out += `\x1b[${row + 1};1H`;
      const line = buf.getLine(buf.baseY + row);
      if (!line) {
        out += '\x1b[0m\x1b[K';
        continue;
      }
      // Last cell that must be written explicitly; everything after it is
      // a default blank and is cleared with one EL.
      let last = -1;
      for (let x = Math.min(line.length, this._cols) - 1; x >= 0; x--) {
        if (!line.getCell(x, cell)) continue;
        const chars = cell.getChars();
        if ((chars !== '' && chars !== ' ') || !cell.isBgDefault() || cell.isInverse()
          || cell.isUnderline() || cell.isStrikethrough() || cell.isOverline()) {
          last = x;
          break;
        }
      }
      let sgr = '0';
      for (let x = 0; x <= last; x++) {
        if (!line.getCell(x, cell)) continue;
        if (cell.getWidth() === 0) continue; // right half of a wide char
        const next = cellSgr(cell);
        if (next !== sgr) {
          out += `\x1b[${next}m`;
          sgr = next;
        }
        out += cell.getChars() || ' ';
      }
      out += '\x1b[0m\x1b[K';
    }
    return out;
  }

  /** Visible rows, scroll region and cursor, for the debug screen endpoint. */
  /** Whether the program asked for bracketed paste (DECSET 2004). */
  get bracketedPaste(): boolean {
    try {
      return Boolean(this.term.modes.bracketedPasteMode);
    } catch {
      return false;
    }
  }

  debugState(): { cols: number; rows: number; scroll: [number, number]; cursor: [number, number]; alt: boolean; history: string[]; lines: string[] } {
    const buf = this.term.buffer.active as unknown as {
      baseY: number; cursorX: number; cursorY: number; type?: string;
      getLine(y: number): { translateToString(trimRight?: boolean): string } | undefined;
    };
    const lines: string[] = [];
    for (let row = 0; row < this._rows; row++) lines.push(buf.getLine(buf.baseY + row)?.translateToString(true) ?? '');
    const region = this.scrollRegion();
    return {
      cols: this._cols,
      rows: this._rows,
      scroll: region ? [region.top, region.bottom] : [0, this._rows - 1],
      cursor: [buf.cursorX, buf.cursorY],
      alt: buf.type === 'alternate',
      history: [...this._history],
      lines,
    };
  }

  /** Non-default scroll region (0-based, inclusive), or null for full screen. */
  private scrollRegion(): { top: number; bottom: number } | null {
    const core = this.term._core as unknown as { buffer?: { scrollTop?: number; scrollBottom?: number } };
    const top = core.buffer?.scrollTop;
    const bottom = core.buffer?.scrollBottom;
    if (typeof top !== 'number' || typeof bottom !== 'number') return null;
    if (top === 0 && bottom === this._rows - 1) return null;
    if (top < 0 || bottom >= this._rows || top >= bottom) return null;
    return { top, bottom };
  }

  get cols(): number { return this._cols; }
  get rows(): number { return this._rows; }

  dispose(): void {
    try {
      this.term.dispose();
    } catch {
      // Ignore cleanup failures from an already-corrupt headless terminal.
    }
  }
}

interface HeadlessCell {
  getWidth(): number;
  getChars(): string;
  getFgColor(): number;
  getBgColor(): number;
  isFgRGB(): boolean;
  isBgRGB(): boolean;
  isFgPalette(): boolean;
  isBgPalette(): boolean;
  isBgDefault(): boolean;
  isBold(): number;
  isItalic(): number;
  isDim(): number;
  isUnderline(): number;
  isBlink(): number;
  isInverse(): number;
  isInvisible(): number;
  isStrikethrough(): number;
  isOverline(): number;
}

interface PaintBuffer {
  type?: string;
  baseY: number;
  cursorX: number;
  cursorY: number;
  getLine(y: number): HeadlessLine | undefined;
  getNullCell(): HeadlessCell;
}

interface HeadlessLine {
  length: number;
  getCell(x: number, cell?: HeadlessCell): HeadlessCell | undefined;
}

function colorSgr(isRgb: boolean, isPalette: boolean, color: number, base: 30 | 40): string {
  if (isRgb) return `;${base + 8};2;${(color >> 16) & 0xff};${(color >> 8) & 0xff};${color & 0xff}`;
  if (!isPalette) return '';
  if (color < 8) return `;${base + color}`;
  if (color < 16) return `;${base + 60 + color - 8}`;
  return `;${base + 8};5;${color}`;
}

/** Full SGR parameter list (starting from reset) for one cell's attributes. */
function cellSgr(cell: HeadlessCell): string {
  let s = '0';
  if (cell.isBold()) s += ';1';
  if (cell.isDim()) s += ';2';
  if (cell.isItalic()) s += ';3';
  if (cell.isUnderline()) s += ';4';
  if (cell.isBlink()) s += ';5';
  if (cell.isInverse()) s += ';7';
  if (cell.isInvisible()) s += ';8';
  if (cell.isStrikethrough()) s += ';9';
  if (cell.isOverline()) s += ';53';
  s += colorSgr(cell.isFgRGB(), cell.isFgPalette(), cell.getFgColor(), 30);
  s += colorSgr(cell.isBgRGB(), cell.isBgPalette(), cell.getBgColor(), 40);
  return s;
}

function normalizeDimension(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}
