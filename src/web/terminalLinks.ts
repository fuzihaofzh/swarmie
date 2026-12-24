/**
 * iTerm-style Cmd+click targets in terminal output.
 *
 * xterm.js only understands OSC 8 hyperlinks and has no notion of plain-text
 * URLs or file paths. This module scans a logical terminal line (following
 * wrapped rows), finds `http(s)://` URLs and path-like tokens such as
 * `src/web/App.tsx:42`, and exposes them through xterm's link-provider API.
 *
 * Detection is deliberately pure so it can be unit-tested without a terminal.
 * Opening happens through the supplied callback: `terminalLinkOpen.ts` decides
 * between `window.open` for URLs and a server-side `open` for files.
 */

import type { IBuffer, IBufferRange, ILink, ILinkProvider, Terminal } from '@xterm/xterm';

export type TerminalLinkKind = 'url' | 'file';

export interface TerminalLinkMatch {
  kind: TerminalLinkKind;
  /** The text shown in the terminal, including any `:line:col` suffix. */
  text: string;
  /** Absolute or relative path; empty for URLs. */
  path: string;
  /** URL to open; empty for files. */
  url: string;
  line?: number;
  column?: number;
  /** Inclusive offset in the scanned text. */
  start: number;
  /** Exclusive offset in the scanned text. */
  end: number;
}

/** Extensions that make a bare filename (no slash) worth linking. */
const FILE_EXTENSIONS: Record<string, true> = {
  astro: true, bash: true, bat: true, c: true, cc: true, cfg: true, cjs: true,
  clj: true, cljs: true, conf: true, cpp: true, cs: true, css: true, csv: true,
  cxx: true, dart: true, diff: true, env: true, erl: true, ex: true, exs: true,
  fish: true, gitignore: true, go: true, gql: true, gradle: true, graphql: true,
  h: true, hpp: true, hs: true, htm: true, html: true, ini: true, ipynb: true,
  java: true, js: true, json: true, json5: true, jsonc: true, jsx: true,
  kt: true, kts: true, less: true, lock: true, log: true, lua: true, m: true,
  markdown: true, md: true, mdx: true, mjs: true, mm: true, nim: true,
  patch: true, php: true, plist: true, proto: true, ps1: true, py: true,
  pyi: true, r: true, rb: true, rs: true, sass: true, scala: true, scss: true,
  sh: true, sql: true, svelte: true, sv: true, swift: true, tex: true,
  toml: true, ts: true, tsx: true, tsv: true, txt: true, v: true, vue: true,
  wasm: true, xml: true, yaml: true, yml: true, zig: true, zsh: true,
};

// Path alternatives, in order:
//   * relative path with a slash: `src/foo.ts`
//   * Windows drive path: `C:\Users\me\foo.ts`
//   * home or dot-prefixed path: `~/foo`, `./foo`, `../foo`
//   * absolute POSIX path: `/Users/me/foo`
//   * bare filename: `README.md`
// A trailing `:line[:col]` is captured separately so it can be stripped from
// the path that is handed to the opener.
const FILE_RE = /(?:(?<![\w@+./\\-])(?:[A-Za-z0-9_@+.-]+[\\/])+[A-Za-z0-9_@+.-]+|(?:[A-Za-z]:[\\/])[^\s"'`<>|,;()[\]{}:]+|(?:~|\.{1,2})[\\/][^\s"'`<>|,;()[\]{}:]+|\/[^\s"'`<>|,;()[\]{}:]+|(?<![\w@+./\\-])(?:\.[A-Za-z0-9_@+.-]+|[A-Za-z0-9_@+.-]+\.[A-Za-z][A-Za-z0-9]{0,7}))(?::(\d+)(?::(\d+))?)?/g;

const URL_RE = /\b(?:https?:\/\/|file:\/\/)[^\s"'`<>\\^|]+/gi;

function countChar(value: string, char: string): number {
  let count = 0;
  for (const candidate of value) if (candidate === char) count++;
  return count;
}

/**
 * Drop punctuation that belongs to the surrounding prose, not the link:
 * sentence-ending dots/commas and unmatched closing brackets. A closing
 * bracket with a matching opener inside the link is kept (`Foo_(bar)`).
 */
function trimLinkEnd(text: string, start: number, end: number): number {
  let trimmed = end;
  while (trimmed > start) {
    const char = text[trimmed - 1];
    if (char === '.' || char === ',' || char === ';' || char === ':' || char === '!' || char === '?' || char === "'" || char === '"') {
      trimmed--;
      continue;
    }
    if (char === ')' || char === ']' || char === '}') {
      const opener = char === ')' ? '(' : char === ']' ? '[' : '{';
      const body = text.slice(start, trimmed - 1);
      if (countChar(body, char) > countChar(body, opener)) {
        trimmed--;
        continue;
      }
    }
    break;
  }
  return trimmed;
}

function fileUrlToPath(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'file:') return null;
    let path = decodeURIComponent(url.pathname);
    if (url.hostname && url.hostname !== 'localhost') {
      path = `//${url.hostname}${path}`;
    }
    // file:///C:/Users/... -> C:/Users/...
    if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
    return path || null;
  } catch {
    return null;
  }
}

/**
 * Find clickable URLs and file paths in one logical line of terminal text.
 * URL matches win over path matches so `https://host/path` yields one link.
 */
export function detectTerminalLinks(text: string): TerminalLinkMatch[] {
  const links: TerminalLinkMatch[] = [];

  URL_RE.lastIndex = 0;
  for (let match = URL_RE.exec(text); match; match = URL_RE.exec(text)) {
    const start = match.index;
    const end = trimLinkEnd(text, start, start + match[0].length);
    if (end <= start) continue;
    const shown = text.slice(start, end);
    if (/^file:/i.test(shown)) {
      const path = fileUrlToPath(shown);
      if (!path) continue;
      links.push({ kind: 'file', text: shown, path, url: '', start, end });
    } else {
      links.push({ kind: 'url', text: shown, path: '', url: shown, start, end });
    }
  }

  FILE_RE.lastIndex = 0;
  for (let match = FILE_RE.exec(text); match; match = FILE_RE.exec(text)) {
    const start = match.index;
    let end = trimLinkEnd(text, start, start + match[0].length);
    if (end <= start) continue;

    let line: number | undefined;
    let column: number | undefined;
    let pathEnd = end;
    const suffix = /:(\d+)(?::(\d+))?$/.exec(text.slice(start, end));
    if (suffix) {
      line = Number(suffix[1]);
      column = suffix[2] !== undefined ? Number(suffix[2]) : undefined;
      pathEnd = start + suffix.index;
    }

    const path = text.slice(start, pathEnd);
    if (!path || path === '/' || path.includes('://')) continue;

    // A bare name must look like a real file, not a sentence fragment or a
    // version number (`1.2.3` has an all-digit "extension").
    if (!path.includes('/') && !path.includes('\\')) {
      const dot = path.lastIndexOf('.');
      const extension = dot >= 0 ? path.slice(dot + 1).toLowerCase() : '';
      if (!FILE_EXTENSIONS[extension] || /^\d+$/.test(extension)) continue;
    }

    // Skip path-like substrings already covered by a URL.
    const overlaps = links.some((link) => start < link.end && end > link.start);
    if (overlaps) continue;

    links.push({
      kind: 'file',
      text: text.slice(start, end),
      path,
      url: '',
      line,
      column,
      start,
      end,
    });
  }

  return links.sort((a, b) => a.start - b.start);
}

/** Cmd on macOS; Ctrl (or Cmd with a PC keyboard) elsewhere. */
export function isTerminalLinkOpenModifier(
  event: Pick<MouseEvent, 'metaKey' | 'ctrlKey'>,
  platform?: string,
): boolean {
  const hint = platform ?? (typeof navigator !== 'undefined' ? navigator.platform : '');
  const isMac = /Mac|iPhone|iPad|iPod/i.test(hint);
  return isMac ? event.metaKey : event.ctrlKey || event.metaKey;
}

/** How far (px) the pointer may travel between press and release of a click. */
const CLICK_SLOP_PX = 4;

export type TerminalLinkClickHandler = (event: MouseEvent) => void;

/**
 * Turns a press + release on a hovered link into one click.
 *
 * xterm's own `activate` only fires when the link object is identical on
 * mousedown and mouseup, but it rebuilds that object every time the row is
 * re-rendered. In a TUI that keeps redrawing, clicks are therefore dropped at
 * random. Remembering what was under the pointer at mousedown avoids that.
 */
export class TerminalLinkClicks {
  private hovered: TerminalLinkClickHandler | null = null;
  private pressed: { open: TerminalLinkClickHandler; x: number; y: number } | null = null;

  hover(open: TerminalLinkClickHandler): void {
    this.hovered = open;
  }

  leave(): void {
    this.hovered = null;
  }

  attach(element: HTMLElement): void {
    // Capture: xterm stops propagation of some events while an app tracks the mouse.
    element.addEventListener('mousedown', (event) => this.handleMouseDown(event), true);
    element.addEventListener('mouseup', (event) => this.handleMouseUp(event), true);
  }

  handleMouseDown(event: MouseEvent): void {
    this.pressed = event.button === 0 && this.hovered
      ? { open: this.hovered, x: event.clientX, y: event.clientY }
      : null;
  }

  handleMouseUp(event: MouseEvent): void {
    const pressed = this.pressed;
    this.pressed = null;
    if (!pressed || event.button !== 0) return;
    // A drag is a text selection, not a click.
    if (Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) > CLICK_SLOP_PX) return;
    pressed.open(event);
  }
}

/** An unmodified first click; double-clicks and Shift/Alt clicks select text. */
export function isPlainLinkClick(
  event: Pick<MouseEvent, 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'detail'>,
): boolean {
  return !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.detail <= 1;
}

/**
 * Collect the physical rows that make up the logical line containing `row`.
 * xterm marks continuation rows with `isWrapped`; the extra space heuristic
 * mirrors the official web-links addon so unrelated rows are not glued on.
 */
function getWindowedLine(
  buffer: IBuffer,
  row: number,
): { text: string; startRow: number } | null {
  const target = buffer.getLine(row);
  if (!target) return null;

  const segments: Array<{ row: number; text: string }> = [
    { row, text: target.translateToString(true) },
  ];
  let total = segments[0].text.length;

  if (target.isWrapped && segments[0].text[0] !== ' ') {
    let current = row;
    while (total < 2048) {
      const previous = buffer.getLine(current - 1);
      if (!previous) break;
      const text = previous.translateToString(true);
      segments.unshift({ row: current - 1, text });
      total += text.length;
      current--;
      if (!previous.isWrapped || text.includes(' ')) break;
    }
  }

  let current = row;
  while (total < 2048) {
    const next = buffer.getLine(current + 1);
    if (!next || !next.isWrapped) break;
    const text = next.translateToString(true);
    segments.push({ row: current + 1, text });
    total += text.length;
    current++;
    if (text.includes(' ')) break;
  }

  return { text: segments.map((segment) => segment.text).join(''), startRow: segments[0].row };
}

/**
 * Map a character offset in the joined logical line onto a buffer cell.
 * Returns `[row, col]` (0-based). Copied from xterm's web-links addon so wide
 * characters and wrapped lines land on the same cells xterm highlights.
 */
function mapStringIndex(
  buffer: IBuffer,
  row: number,
  col: number,
  remaining: number,
): [number, number] {
  const cell = buffer.getNullCell();
  let currentRow = row;
  let currentCol = col;

  while (remaining) {
    const line = buffer.getLine(currentRow);
    if (!line) return [-1, -1];
    for (let x = currentCol; x < line.length; x++) {
      line.getCell(x, cell);
      const chars = cell.getChars();
      if (cell.getWidth()) {
        remaining -= chars.length || 1;
        if (x === line.length - 1 && chars === '') {
          const next = buffer.getLine(currentRow + 1);
          if (next && next.isWrapped) {
            next.getCell(0, cell);
            if (cell.getWidth() === 2) remaining += 1;
          }
        }
      }
      if (remaining < 0) return [currentRow, x];
    }
    currentRow++;
    currentCol = 0;
  }
  return [currentRow, currentCol];
}

export interface TerminalLinkProviderOptions {
  /** Called only for Cmd/Ctrl+click on a detected link. */
  onActivate: (link: TerminalLinkMatch) => void;
  clicks: TerminalLinkClicks;
}

/**
 * Build an xterm link provider. Links underline and show a pointer only while
 * the open modifier is held, matching iTerm's discoverability.
 */
export function createTerminalLinkProvider(
  term: Terminal,
  options: TerminalLinkProviderOptions,
): ILinkProvider {
  return {
    provideLinks(bufferLineNumber, callback) {
      const buffer = term.buffer.active;
      const windowed = getWindowedLine(buffer, bufferLineNumber - 1);
      if (!windowed) {
        callback(undefined);
        return;
      }

      const links: ILink[] = [];
      for (const match of detectTerminalLinks(windowed.text)) {
        const [startRow, startCol] = mapStringIndex(buffer, windowed.startRow, 0, match.start);
        const [endRow, endCol] = mapStringIndex(buffer, startRow, startCol, match.end - match.start);
        if (startRow < 0 || endRow < 0) continue;

        const range: IBufferRange = {
          start: { x: startCol + 1, y: startRow + 1 },
          end: { x: endCol, y: endRow + 1 },
        };

        const link: ILink = {
          range,
          text: match.text,
          decorations: { underline: false, pointerCursor: false },
          // Clicks go through TerminalLinkClicks, which survives re-renders.
          activate() {},
          hover(event) {
            options.clicks.hover((click) => {
              if (isTerminalLinkOpenModifier(click)) options.onActivate(match);
            });
            if (!isTerminalLinkOpenModifier(event)) return;
            // xterm installs the live decorations right after this callback.
            queueMicrotask(() => {
              if (!link.decorations) return;
              link.decorations.underline = true;
              link.decorations.pointerCursor = true;
            });
          },
          leave() {
            options.clicks.leave();
          },
        };
        links.push(link);
      }

      callback(links.length > 0 ? links : undefined);
    },
  };
}
