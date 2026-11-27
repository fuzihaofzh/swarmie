/**
 * Inline image support for the browser terminal.
 *
 * xterm.js has no graphics protocol: Kitty APC, iTerm2 OSC 1337 and Sixel
 * sequences are swallowed by its parser, so a program that draws pictures
 * through the terminal (an agent showing a screenshot, `imgcat`, `chafa`,
 * `img2sixel`, …) leaves blank rows behind. This module decodes those
 * sequences out of the byte stream and paints the pictures in a DOM layer
 * positioned over `.xterm-screen`, the same way the KaTeX overlay works.
 *
 * Layout is never invented here: the emitting program already reserved text
 * rows for the picture (iTerm2 clients emit SAVE + CUU + image + RESTORE, Kitty
 * clients write placeholder cells, Sixel clients move the cursor themselves),
 * so the layer only has to record where the cursor was when the sequence
 * arrived and keep the picture glued to that buffer row while the viewport
 * scrolls.
 */

import type { IDisposable, IMarker, Terminal } from '@xterm/xterm';

/** Terminal output is untrusted: cap what a single sequence can make us hold. */
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 16_000_000;
const MAX_CARRY = 16 * 1024 * 1024;
const MAX_SIXEL_WIDTH = 4096;
const MAX_SIXEL_HEIGHT = 8192;
const MAX_ENTRIES = 64;

export type SizeSpec =
  | { unit: 'auto' }
  | { unit: 'px'; value: number }
  | { unit: 'pct'; value: number }
  | { unit: 'cells'; value: number };

export interface Iterm2Image {
  kind: 'iterm2';
  bytes: Uint8Array;
  width?: SizeSpec;
  height?: SizeSpec;
  preserveAspectRatio: boolean;
}

export interface KittyImage {
  kind: 'kitty';
  action: 'display' | 'delete';
  imageId: number;
  /** Encoded image bytes (PNG for f=32/f=100, raw for f=24). */
  data?: Uint8Array;
  format: number;
  pixelWidth?: number;
  pixelHeight?: number;
  cols?: number;
  rows?: number;
}

export interface SixelImage {
  kind: 'sixel';
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
}

export type ImagePayload = Iterm2Image | KittyImage | SixelImage;

export type StreamEvent = { text: string } | { image: ImagePayload } | { query: 'cell-size' };

function parseSizeSpec(raw: string | undefined): SizeSpec | undefined {
  if (!raw) return undefined;
  const value = raw.trim();
  if (!value) return undefined;
  if (value === 'auto') return { unit: 'auto' };
  if (value.endsWith('%')) {
    const n = Number.parseFloat(value.slice(0, -1));
    return Number.isFinite(n) ? { unit: 'pct', value: n } : undefined;
  }
  if (value.endsWith('px')) {
    const n = Number.parseFloat(value.slice(0, -2));
    return Number.isFinite(n) ? { unit: 'px', value: n } : undefined;
  }
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? { unit: 'cells', value: n } : undefined;
}

function decodeBase64(raw: string): Uint8Array | null {
  const clean = raw.replace(/\s+/g, '');
  // 4/3 expansion: reject before atob() allocates a giant string.
  if (clean.length > (MAX_IMAGE_BYTES * 4) / 3) return null;
  try {
    const binary = atob(clean);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** Index of the terminating byte (`idx` into `data`) or -1 when incomplete. */
function findStringEnd(data: string, from: number, allowBell: boolean): number {
  for (let i = from; i < data.length; i += 1) {
    const ch = data[i];
    if (allowBell && ch === '\x07') return i;
    if (ch === '\x1b' && data[i + 1] === '\\') return i;
  }
  return -1;
}

/** iTerm2 `OSC 1337;File=key=value;…:base64` (the payload is everything after `File=`). */
function parseIterm2File(body: string): Iterm2Image | null {
  const colon = body.indexOf(':');
  if (colon < 0) return null;
  const paramsText = body.slice(0, colon);
  const dataText = body.slice(colon + 1);
  const params = new Map<string, string>();
  for (const part of paramsText.split(';')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    params.set(part.slice(0, eq).toLowerCase(), part.slice(eq + 1));
  }
  if (params.get('inline') === '0' || dataText.length === 0) return null;
  const bytes = decodeBase64(dataText);
  if (!bytes) return null;
  return {
    kind: 'iterm2',
    bytes,
    width: parseSizeSpec(params.get('width')),
    height: parseSizeSpec(params.get('height')),
    // iTerm2's default is to preserve the aspect ratio.
    preserveAspectRatio: params.get('preserveaspectratio') !== '0',
  };
}

/**
 * Decode one Sixel DCS body (`ESC P <params> q <data> ESC \`).
 * Returns null when the payload is malformed or exceeds the size caps.
 */
export function decodeSixel(input: string): SixelImage | null {
  const q = input.indexOf('q');
  if (q < 0) return null;
  const data = input.slice(q + 1);
  const registers = new Map<number, number>();
  let currentColor = 0;
  registers.set(0, 0xffffff);

  let width = 0;
  let height = 0;
  let x = 0;
  let y = 0;
  // Sparse band rows: sixel paints in 6-pixel bands, so a band only allocates
  // when a pixel in it is actually lit.
  const bands = new Map<number, Uint32Array>();
  let bandWidth = 0;
  let lit = 0;

  const ensureBand = (band: number): Uint32Array | null => {
    let row = bands.get(band);
    if (row) return row;
    row = new Uint32Array(bandWidth);
    bands.set(band, row);
    return row;
  };
  const grow = (needed: number): boolean => {
    if (needed <= bandWidth) return true;
    const next = Math.min(MAX_SIXEL_WIDTH, Math.max(needed, bandWidth * 2, 256));
    if (next < needed) return false;
    for (const [band, row] of bands) {
      const wider = new Uint32Array(next);
      wider.set(row);
      bands.set(band, wider);
    }
    bandWidth = next;
    return true;
  };
  const paint = (px: number, py: number, color: number): void => {
    if (px >= MAX_SIXEL_WIDTH || py >= MAX_SIXEL_HEIGHT) return;
    if (!grow(px + 1)) return;
    const band = ensureBand(Math.floor(py / 6));
    if (!band) return;
    if (band[px] === 0) lit += 1;
    band[px] = 0x1000000 | color; // 0x1000000 marks "painted" (color 0x000000 is valid)
    if (px + 1 > width) width = px + 1;
    if (py + 1 > height) height = py + 1;
  };

  let i = 0;
  while (i < data.length) {
    const ch = data[i];
    if (ch === '"') {
      // Raster attributes: "Pan;Pad;Ph;Pv
      const end = data.indexOf(ch, i + 1);
      const raster = data.slice(i + 1, end < 0 ? data.length : end);
      const parts = raster.split(';').map((p) => Number.parseInt(p, 10));
      if (Number.isFinite(parts[2]) && parts[2] > 0) {
        if (!grow(parts[2])) return null;
      }
      if (Number.isFinite(parts[3]) && parts[3] > 0) {
        if (parts[3] > MAX_SIXEL_HEIGHT) return null;
      }
      i = end < 0 ? data.length : end;
      continue;
    }
    if (ch === '#') {
      let j = i + 1;
      let register = 0;
      while (j < data.length && data[j] >= '0' && data[j] <= '9') {
        register = register * 10 + (data.charCodeAt(j) - 48);
        j += 1;
      }
      const params: number[] = [];
      while (j < data.length && data[j] === ';' && params.length < 5) {
        j += 1;
        let value = 0;
        while (j < data.length && data[j] >= '0' && data[j] <= '9') {
          value = value * 10 + (data.charCodeAt(j) - 48);
          j += 1;
        }
        params.push(value);
      }
      if (params[0] === 2) {
        const r = Math.min(255, Math.round(((params[1] ?? 0) * 255) / 100));
        const g = Math.min(255, Math.round(((params[2] ?? 0) * 255) / 100));
        const b = Math.min(255, Math.round(((params[3] ?? 0) * 255) / 100));
        registers.set(register, (r << 16) | (g << 8) | b);
      }
      currentColor = registers.get(register) ?? 0xffffff;
      i = j;
      continue;
    }
    if (ch === '!') {
      let j = i + 1;
      let digits = '';
      while (j < data.length && data[j] >= '0' && data[j] <= '9') digits += data[j++];
      const count = Math.max(1, Number.parseInt(digits || '1', 10));
      const glyph = data[j];
      if (glyph === undefined) break;
      const bits = glyph.charCodeAt(0) - 0x3f;
      if (bits >= 0 && bits < 64) {
        for (let n = 0; n < count; n += 1) {
          for (let bit = 0; bit < 6; bit += 1) {
            if (bits & (1 << bit)) paint(x + n, y + bit, currentColor);
          }
        }
        x += count;
      }
      i = j + 1;
      continue;
    }
    if (ch === '$') {
      x = 0;
      i += 1;
      continue;
    }
    if (ch === '-') {
      x = 0;
      y += 6;
      i += 1;
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code >= 0x3f && code <= 0x7e) {
      const bits = code - 0x3f;
      for (let bit = 0; bit < 6; bit += 1) {
        if (bits & (1 << bit)) paint(x, y + bit, currentColor);
      }
      x += 1;
    }
    i += 1;
  }

  if (width === 0 || height === 0) return null;
  if (width * height > MAX_IMAGE_PIXELS) return null;
  if (lit === 0) return null;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (const [band, row] of bands) {
    const baseY = band * 6;
    for (let px = 0; px < width; px += 1) {
      const packed = row[px];
      if (!packed) continue;
      const color = packed & 0xffffff;
      for (let bit = 0; bit < 6; bit += 1) {
        const py = baseY + bit;
        if (py >= height) break;
        const off = (py * width + px) * 4;
        rgba[off] = (color >> 16) & 0xff;
        rgba[off + 1] = (color >> 8) & 0xff;
        rgba[off + 2] = color & 0xff;
        rgba[off + 3] = 255;
      }
    }
  }
  return { kind: 'sixel', width, height, rgba };
}

/** A held sequence may be replayed as text only when it is a bare control prefix. */
export function isReleasableCarry(carry: string): boolean {
  return /^\x1b(\[[0-9;]*)?$/.test(carry);
}

/** Blob part for a decoded payload (copies only the view's own bytes). */
function blobOf(bytes: Uint8Array): Blob {
  const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return new Blob([copy]);
}

/**
 * Streaming splitter: turns terminal bytes into text runs plus image payloads.
 * Sequences split across writes (a base64 payload easily spans many frames)
 * are carried until complete.
 */
export class TerminalImageStreamParser {
  private carry = '';
  private queryTail = '';
  private kitty = new Map<number, { action: string; format: number; base64: string; w: number; h: number; cols?: number; rows?: number }>();

  reset(): void {
    this.carry = '';
    this.queryTail = '';
    this.kitty.clear();
  }

  /** True when a partial sequence is buffered (used by tests / diagnostics). */
  get pending(): number {
    return this.carry.length;
  }

  /** The held partial sequence (empty when nothing is buffered). */
  get pendingSequence(): string {
    return this.carry;
  }

  push(input: string): StreamEvent[] {
    const events: StreamEvent[] = [];

    // `CSI 16 t` asks for the cell size in pixels. It is small enough that a
    // split across writes is rare, but the four-byte tail catches it anyway;
    // the sequence itself is left in the stream (xterm ignores it).
    const probe = this.queryTail + input;
    if (probe.includes('\x1b[16t')) events.push({ query: 'cell-size' });
    this.queryTail = probe.slice(-4);

    const data = this.carry + input;
    this.carry = '';
    let text = '';

    const flushText = (): void => {
      if (text) {
        events.push({ text });
        text = '';
      }
    };

    let i = 0;
    while (i < data.length) {
      const esc = data.indexOf('\x1b', i);
      if (esc < 0) {
        text += data.slice(i);
        break;
      }
      if (esc > i) text += data.slice(i, esc);
      const kind = data[esc + 1];
      if (kind === ']' || kind === '_' || kind === 'P') {
        const end = findStringEnd(data, esc + 2, kind === ']');
        if (end < 0) {
          this.carry = data.slice(esc);
          if (this.carry.length > MAX_CARRY) {
            // Never let one broken sequence pin unbounded memory.
            this.carry = '';
            // eslint-disable-next-line no-console
            console.warn('[swarmie] dropped oversized terminal image sequence');
          }
          break;
        }
        const payload = data.slice(esc + 2, end);
        const seqEnd = kind === ']' ? end + (data[end] === '\x07' ? 1 : 2) : end + 2;
        let consumed = false;
        if (kind === ']') consumed = this.handleOsc(payload, (ev) => { flushText(); events.push(ev); });
        else if (kind === '_') consumed = this.handleApc(payload, (ev) => { flushText(); events.push(ev); });
        else consumed = this.handleDcs(payload, (ev) => { flushText(); events.push(ev); });
        if (!consumed) text += data.slice(esc, seqEnd);
        i = seqEnd;
        continue;
      }
      // Not one of our introducers: keep the ESC and keep scanning after it.
      text += '\x1b';
      i = esc + 1;
    }
    flushText();
    return events;
  }

  /** Release a held partial sequence (a lone ESC that never completes). */
  releaseCarry(): string {
    const out = this.carry;
    this.carry = '';
    return out;
  }

  private handleOsc(payload: string, emit: (event: StreamEvent) => void): boolean {
    if (!payload.startsWith('1337;')) return false;
    const body = payload.slice('1337;'.length);
    if (body === 'ReportCellSize') {
      emit({ query: 'cell-size' });
      return true;
    }
    if (!body.startsWith('File=')) return false;
    const image = parseIterm2File(body.slice('File='.length));
    // A malformed/oversized inline file is still ours: swallow it rather than
    // spilling a megabyte of base64 into the terminal as text.
    if (image) emit({ image });
    return true;
  }

  private handleApc(payload: string, emit: (event: StreamEvent) => void): boolean {
    if (!payload.startsWith('G')) return false;
    const semi = payload.indexOf(';');
    const control = semi < 0 ? payload.slice(1) : payload.slice(1, semi);
    const body = semi < 0 ? '' : payload.slice(semi + 1);
    const params = new Map<string, string>();
    for (const part of control.split(',')) {
      if (!part) continue;
      const eq = part.indexOf('=');
      if (eq < 0) params.set(part, '');
      else params.set(part.slice(0, eq), part.slice(eq + 1));
    }
    const action = params.get('a') ?? '';
    const id = Number.parseInt(params.get('i') ?? '0', 10);
    if (!Number.isFinite(id)) return true;
    if (action === 'd') {
      this.kitty.delete(id);
      emit({ image: { kind: 'kitty', action: 'delete', imageId: id, format: 0 } });
      return true;
    }
    if (!body) return true;
    const more = params.get('m') === '1';
    const format = Number.parseInt(params.get('f') ?? '32', 10);
    let entry = this.kitty.get(id);
    if (!entry) {
      entry = {
        action,
        format,
        base64: '',
        w: Number.parseInt(params.get('s') ?? '0', 10) || 0,
        h: Number.parseInt(params.get('v') ?? '0', 10) || 0,
        cols: Number.parseInt(params.get('c') ?? '0', 10) || undefined,
        rows: Number.parseInt(params.get('r') ?? '0', 10) || undefined,
      };
      this.kitty.set(id, entry);
    } else if (action) {
      entry.action = action;
    }
    if (entry.base64.length + body.length > (MAX_IMAGE_BYTES * 4) / 3) {
      this.kitty.delete(id);
      return true;
    }
    entry.base64 += body;
    if (more) return true;
    const bytes = decodeBase64(entry.base64);
    this.kitty.delete(id);
    if (!bytes) return true;
    if (entry.action === 'T' || entry.action === 'p') {
      emit({
        image: {
          kind: 'kitty',
          action: 'display',
          imageId: id,
          data: bytes,
          format: entry.format,
          pixelWidth: entry.w || undefined,
          pixelHeight: entry.h || undefined,
          cols: entry.cols,
          rows: entry.rows,
        },
      });
    }
    return true;
  }

  private handleDcs(payload: string, emit: (event: StreamEvent) => void): boolean {
    // Sixel: DCS with the final byte `q` (optionally prefixed by parameters).
    if (!/^[0-9;]*q/.test(payload)) return false;
    const image = decodeSixel(payload);
    if (image) emit({ image });
    return true;
  }
}

interface ImageEntry {
  el: HTMLElement;
  marker: IMarker | null;
  absRow: number;
  col: number;
  width: number;
  height: number;
  url?: string;
  imageId?: number;
  removed: boolean;
}

export interface TerminalImageLayerOptions {
  /** Send a terminal reply (cell-size queries) back to the PTY. */
  sendInput?: (data: string) => void;
}

/**
 * DOM overlay that paints decoded images over the terminal grid and keeps them
 * anchored to the buffer row they were emitted at.
 */
export class TerminalImageLayer {
  private readonly parser = new TerminalImageStreamParser();
  private readonly entries = new Set<ImageEntry>();
  private overlay: HTMLDivElement | null = null;
  private host: HTMLElement | null = null;
  private cellW = 0;
  private cellH = 0;
  private raf = 0;
  private disposers: IDisposable[] = [];
  private pendingWrites: Array<{ events: StreamEvent[]; done?: () => void }> = [];
  private writing = false;
  private carryTimer: number | null = null;
  private pendingQuery = false;
  private disposed = false;

  constructor(
    private readonly term: Terminal,
    private readonly options: TerminalImageLayerOptions = {},
  ) {}

  attach(): void {
    this.disposers.push(this.term.onRender(() => this.schedulePosition()));
    this.disposers.push(this.term.onScroll(() => this.schedulePosition()));
    this.disposers.push(this.term.onResize(() => {
      this.cellW = 0;
      this.cellH = 0;
      this.ensureOverlay();
      this.schedulePosition();
    }));
    this.disposers.push(this.term.buffer.onBufferChange(() => this.clear()));
    this.ensureOverlay();
  }

  dispose(): void {
    this.disposed = true;
    for (const disposable of this.disposers) {
      try {
        disposable.dispose();
      } catch {
        /* ignore */
      }
    }
    this.disposers = [];
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    window.clearTimeout(this.carryTimer ?? undefined);
    this.carryTimer = null;
    this.clear();
    this.overlay?.remove();
    this.overlay = null;
    this.host = null;
  }

  /** Drop every picture, queued chunk and half-parsed sequence (history rebuild, buffer switch, unmount). */
  clear(): void {
    this.parser.reset();
    this.pendingWrites.length = 0;
    for (const entry of [...this.entries]) this.removeEntry(entry);
  }

  /**
   * Feed terminal output. Text is written to xterm exactly as before; image
   * sequences are extracted and painted once the text before them is parsed,
   * which is what makes the recorded cursor position the image origin.
   */
  write(data: string, done?: () => void): void {
    if (this.disposed) {
      this.term.write(data, done);
      return;
    }
    // Parse in arrival order, but serialise the xterm writes: a chunk that
    // ends in the middle of an image sequence resumes via a write callback, and
    // a later chunk must not jump the queue ahead of that continuation.
    const events = this.parser.push(data);
    this.scheduleCarryFlush();
    this.pendingWrites.push({ events, done });
    this.pump();
  }

  private pump(): void {
    if (this.disposed) return;
    while (!this.writing) {
      const item = this.pendingWrites.shift();
      if (!item) return;
      if (item.events.length === 0) {
        // Everything was held back (partial sequence) — nothing to show yet,
        // but the writer must still advance.
        item.done?.();
        continue;
      }
      this.writing = true;
      this.writeEvents(item.events, () => {
        this.writing = false;
        item.done?.();
        this.pump();
      });
      return;
    }
  }

  /** Write one chunk's events in order; `finish` runs once xterm parsed them. */
  private writeEvents(events: StreamEvent[], finish: () => void): void {
    if (events.length === 1 && 'text' in events[0]) {
      this.term.write(events[0].text, finish);
      return;
    }
    let index = 0;
    const step = (): void => {
      if (this.disposed || index >= events.length) {
        finish();
        return;
      }
      const event = events[index];
      index += 1;
      if ('text' in event) {
        this.term.write(event.text, step);
        return;
      }
      if ('query' in event) {
        this.replyCellSize();
        step();
        return;
      }
      this.place(event.image);
      step();
    };
    step();
  }

  private scheduleCarryFlush(): void {
    if (this.carryTimer || this.parser.pending === 0) return;
    // A bare ESC (the user pressing Escape in a full-screen app) must not sit
    // buffered forever waiting for a sequence that never comes.
    this.carryTimer = window.setTimeout(() => {
      this.carryTimer = null;
      // Only a bare control prefix (ESC, ESC[, CSI digits) is safe to replay
      // as text. A stalled *image* payload must keep waiting for its
      // terminator: releasing it would print hundreds of KB of base64.
      if (!isReleasableCarry(this.parser.pendingSequence)) return;
      const carry = this.parser.releaseCarry();
      if (carry) this.write(carry);
    }, 60);
  }

  private replyCellSize(): void {
    this.ensureOverlay();
    if (!this.options.sendInput) return;
    if (!this.cellW || !this.cellH) {
      // Layout is not measurable yet; retry on the next frame rather than
      // answering with zeros (the client would size every image wrong).
      if (!this.pendingQuery) {
        this.pendingQuery = true;
        requestAnimationFrame(() => {
          this.pendingQuery = false;
          this.replyCellSize();
        });
      }
      return;
    }
    const height = Math.max(1, Math.round(this.cellH));
    const width = Math.max(1, Math.round(this.cellW));
    this.options.sendInput(`\x1b[6;${height};${width}t`);
    this.options.sendInput(`\x1b]1337;ReportCellSize=${height};${width}\x07`);
  }

  private ensureOverlay(): boolean {
    const xtermEl = this.term.element;
    const screen = xtermEl?.querySelector<HTMLElement>('.xterm-screen') ?? null;
    const mount = xtermEl?.parentElement ?? null;
    if (!xtermEl || !screen || !mount) return false;
    if (screen.clientWidth === 0 || screen.clientHeight === 0) return false;
    if (this.overlay && this.host === mount && this.overlay.parentElement === mount) {
      // Reposition (the panel may have moved or resized).
    } else {
      this.overlay?.remove();
      const layer = document.createElement('div');
      layer.className = 'term-image-layer';
      // Keep the geometry self-contained: the layer is correct even if the
      // app stylesheet has not painted yet (or a host embeds this module bare).
      layer.style.position = 'absolute';
      layer.style.overflow = 'hidden';
      layer.style.pointerEvents = 'none';
      layer.style.zIndex = '9';
      mount.style.position = 'relative';
      mount.appendChild(layer);
      this.overlay = layer;
      this.host = mount;
    }
    const sr = screen.getBoundingClientRect();
    const mr = mount.getBoundingClientRect();
    const layer = this.overlay!;
    layer.style.left = `${sr.left - mr.left}px`;
    layer.style.top = `${sr.top - mr.top}px`;
    layer.style.width = `${sr.width}px`;
    layer.style.height = `${sr.height}px`;
    this.cellW = sr.width / Math.max(1, this.term.cols);
    this.cellH = sr.height / Math.max(1, this.term.rows);
    return true;
  }

  private schedulePosition(): void {
    if (this.raf || this.disposed) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.positionAll();
    });
  }

  private positionAll(): void {
    if (this.entries.size === 0 || this.disposed) return;
    if (!this.ensureOverlay()) return;
    const viewportY = this.term.buffer.active.viewportY;
    const screenHeight = this.term.rows * this.cellH;
    for (const entry of [...this.entries]) {
      if (entry.marker?.isDisposed) {
        this.removeEntry(entry);
        continue;
      }
      const line = entry.marker ? entry.marker.line : entry.absRow;
      const top = (line - viewportY) * this.cellH;
      if (top + entry.height <= 0 || top >= screenHeight) {
        entry.el.style.display = 'none';
        continue;
      }
      entry.el.style.display = '';
      entry.el.style.transform = `translate(${entry.col * this.cellW}px, ${top}px)`;
    }
  }

  private place(payload: ImagePayload): void {
    if (!this.ensureOverlay()) return;
    if (this.entries.size >= MAX_ENTRIES) {
      const oldest = this.entries.values().next().value as ImageEntry | undefined;
      if (oldest) this.removeEntry(oldest);
    }
    const buffer = this.term.buffer.active;
    const absRow = buffer.baseY + buffer.cursorY;
    const col = buffer.cursorX;
    // TUIs repaint a line by re-emitting its image sequence. Drop the previous
    // entry for the same cell so a repaint replaces the picture instead of
    // stacking object URLs (and evicting live images at the entry cap).
    for (const existing of [...this.entries]) {
      if (existing.absRow === absRow && existing.col === col) this.removeEntry(existing);
    }
    let marker: IMarker | null = null;
    try {
      marker = this.term.registerMarker(0);
    } catch {
      marker = null;
    }

    if (payload.kind === 'kitty' && payload.action === 'delete') {
      for (const entry of [...this.entries]) {
        if (entry.imageId === payload.imageId) this.removeEntry(entry);
      }
      return;
    }
    if (payload.kind === 'kitty' && (!payload.data || payload.data.length === 0)) return;

    const overlay = this.overlay!;
    const entry: ImageEntry = {
      el: document.createElement('div'),
      marker,
      absRow,
      col,
      width: 0,
      height: 0,
      imageId: payload.kind === 'kitty' ? payload.imageId : undefined,
      removed: false,
    };
    entry.el.className = 'term-image';
    entry.el.style.position = 'absolute';
    entry.el.style.top = '0';
    entry.el.style.left = '0';
    entry.el.style.display = 'none';
    overlay.appendChild(entry.el);
    this.entries.add(entry);
    if (marker) {
      marker.onDispose(() => this.removeEntry(entry));
    }

    if (payload.kind === 'iterm2') {
      const url = URL.createObjectURL(blobOf(payload.bytes));
      entry.url = url;
      const img = document.createElement('img');
      img.alt = '';
      img.draggable = false;
      img.decoding = 'async';
      img.src = url;
      entry.el.appendChild(img);
      const finish = (): void => {
        const naturalW = img.naturalWidth || 0;
        const naturalH = img.naturalHeight || 0;
        const size = this.resolveIterm2Size(payload, naturalW, naturalH);
        this.applySize(entry, size.width, size.height);
      };
      if (img.complete && img.naturalWidth > 0) finish();
      else img.addEventListener('load', finish, { once: true });
      return;
    }

    if (payload.kind === 'sixel') {
      const canvas = this.makeCanvas(payload.width, payload.height, payload.rgba);
      entry.el.appendChild(canvas);
      const width = payload.width;
      const height = payload.height;
      const scaled = this.capWidth(width, height);
      this.applySize(entry, scaled.width, scaled.height);
      return;
    }

    // Kitty: f=24 is raw RGB, f=32/f=100 are PNG.
    const kittyData = payload.data;
    if (!kittyData) {
      this.removeEntry(entry);
      return;
    }
    if (payload.format === 24) {
      const width = payload.pixelWidth ?? 0;
      const height = payload.pixelHeight ?? 0;
      if (!width || !height || kittyData.length < width * height * 3) {
        this.removeEntry(entry);
        return;
      }
      const rgba = new Uint8ClampedArray(width * height * 4);
      for (let p = 0, s = 0; p < width * height; p += 1, s += 3) {
        rgba[p * 4] = kittyData[s];
        rgba[p * 4 + 1] = kittyData[s + 1];
        rgba[p * 4 + 2] = kittyData[s + 2];
        rgba[p * 4 + 3] = 255;
      }
      entry.el.appendChild(this.makeCanvas(width, height, rgba));
      const scaled = this.capWidth(width, height);
      this.applySize(entry, scaled.width, scaled.height);
      return;
    }
    const url = URL.createObjectURL(blobOf(kittyData));
    entry.url = url;
    const img = document.createElement('img');
    img.alt = '';
    img.draggable = false;
    img.decoding = 'async';
    img.src = url;
    entry.el.appendChild(img);
    const finish = (): void => {
      const naturalW = payload.cols && this.cellW ? payload.cols * this.cellW : img.naturalWidth;
      const naturalH = payload.rows && this.cellH ? payload.rows * this.cellH : img.naturalHeight;
      const scaled = this.capWidth(naturalW, naturalH);
      this.applySize(entry, scaled.width, scaled.height);
    };
    if (img.complete && img.naturalWidth > 0) finish();
    else img.addEventListener('load', finish, { once: true });
  }

  private makeCanvas(width: number, height: number, rgba: Uint8ClampedArray): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const image = ctx.createImageData(width, height);
      image.data.set(rgba);
      ctx.putImageData(image, 0, 0);
    }
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    return canvas;
  }

  private resolveIterm2Size(
    payload: Iterm2Image,
    naturalW: number,
    naturalH: number,
  ): { width: number; height: number } {
    const maxW = this.term.cols * this.cellW || naturalW || 1;
    const toPx = (spec: SizeSpec | undefined, axis: 'w' | 'h'): number | undefined => {
      if (!spec || spec.unit === 'auto') return undefined;
      if (spec.unit === 'px') return spec.value;
      if (spec.unit === 'cells') return spec.value * (axis === 'w' ? this.cellW : this.cellH);
      return axis === 'w'
        ? (spec.value / 100) * maxW
        : (spec.value / 100) * (this.term.rows * this.cellH);
    };
    let width = toPx(payload.width, 'w');
    let height = toPx(payload.height, 'h');
    const ratio = naturalW > 0 && naturalH > 0 ? naturalW / naturalH : 1;
    if (width !== undefined && height !== undefined) {
      if (payload.preserveAspectRatio) {
        const scale = Math.min(width / (naturalW || width), height / (naturalH || height));
        width = (naturalW || width) * scale;
        height = (naturalH || height) * scale;
      }
    } else if (width !== undefined) {
      height = payload.preserveAspectRatio && naturalH > 0 ? width / ratio : naturalH || width;
    } else if (height !== undefined) {
      width = payload.preserveAspectRatio && naturalW > 0 ? height * ratio : naturalW || height;
    } else {
      width = naturalW || maxW;
      height = naturalH || width;
    }
    return this.capWidth(width, height);
  }

  private capWidth(width: number, height: number): { width: number; height: number } {
    const maxW = this.term.cols * this.cellW;
    let w = Math.max(1, width);
    let h = Math.max(1, height);
    if (maxW > 0 && w > maxW) {
      const scale = maxW / w;
      w = maxW;
      h *= scale;
    }
    return { width: w, height: h };
  }

  private applySize(entry: ImageEntry, width: number, height: number): void {
    if (entry.removed) return;
    entry.width = Math.max(1, width);
    entry.height = Math.max(1, height);
    entry.el.style.width = `${entry.width}px`;
    entry.el.style.height = `${entry.height}px`;
    const media = entry.el.firstElementChild as HTMLElement | null;
    if (media) {
      media.style.display = 'block';
      media.style.width = '100%';
      media.style.height = '100%';
    }
    entry.el.style.display = '';
    this.schedulePosition();
  }

  private removeEntry(entry: ImageEntry): void {
    if (entry.removed) return;
    entry.removed = true;
    this.entries.delete(entry);
    try {
      entry.marker?.dispose();
    } catch {
      /* ignore */
    }
    entry.el.remove();
    if (entry.url) URL.revokeObjectURL(entry.url);
  }
}
