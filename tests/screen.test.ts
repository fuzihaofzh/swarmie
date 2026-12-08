import { describe, expect, it } from 'vitest';
import { HeadlessScreen } from '../src/adapters/screen.js';

interface InternalHeadlessTerminal {
  _core: {
    _writeBuffer: {
      writeSync(data: string): void;
    };
  };
}

function internalTerm(screen: HeadlessScreen): InternalHeadlessTerminal {
  return (screen as unknown as { term: InternalHeadlessTerminal }).term;
}

describe('HeadlessScreen', () => {
  it('normalizes unsafe dimensions before giving them to xterm', () => {
    const screen = new HeadlessScreen(Number.NaN, Number.POSITIVE_INFINITY);

    expect(screen.cols).toBe(80);
    expect(screen.rows).toBe(24);

    expect(() => screen.resize(Number.NaN, Number.NEGATIVE_INFINITY)).not.toThrow();
    expect(screen.cols).toBe(80);
    expect(screen.rows).toBe(24);

    screen.resize(10.8, 2.9);
    expect(screen.cols).toBe(20);
    expect(screen.rows).toBe(5);

    screen.resize(5000, 5000);
    expect(screen.cols).toBe(1000);
    expect(screen.rows).toBe(300);

    screen.dispose();
  });

  it('recovers when xterm synchronous writes throw from a bad internal state', () => {
    const screen = new HeadlessScreen(80, 24);
    const brokenTerm = internalTerm(screen);

    brokenTerm._core._writeBuffer.writeSync = () => {
      throw new TypeError('xterm buffer state is broken');
    };

    expect(() => screen.write('hello')).not.toThrow();

    expect(internalTerm(screen)).not.toBe(brokenTerm);
    expect(screen.getViewportText()).toContain('hello');

    screen.dispose();
  });

  describe('serializeViewport', () => {
    const viewportWithAttrs = (screen: HeadlessScreen) => {
      const term = (screen as unknown as { term: { buffer: { active: {
        baseY: number; cursorX: number; cursorY: number;
        getLine(y: number): { getCell(x: number): { getChars(): string; getFgColor(): number; isBold(): number; isInverse(): number } | undefined } | undefined;
      } } } }).term;
      const buf = term.buffer.active;
      const cells: string[] = [];
      for (let y = 0; y < screen.rows; y++) {
        const line = buf.getLine(buf.baseY + y);
        for (let x = 0; x < screen.cols; x++) {
          const c = line?.getCell(x);
          cells.push(`${c?.getChars() || ' '}|${c?.getFgColor()}|${c?.isBold()}|${c?.isInverse()}`);
        }
      }
      return { cells, cursor: [buf.cursorX, buf.cursorY] };
    };

    it('repaints a stale screen into an exact copy of the mirror without scrolling', () => {
      const source = new HeadlessScreen(40, 8);
      source.write('history line\r\n'.repeat(20));
      source.write('\x1b[2J\x1b[H\x1b[1;31mbold red\x1b[0m plain \x1b[38;2;1;2;3mrgb\x1b[0m');
      source.write('\x1b[3;5H\x1b[7m inverse \x1b[0m 中文宽字符');
      source.write('\x1b[8;1H\x1b[44mstatus bar to the last column......xx\x1b[0m');
      source.write('\x1b[5;10H');

      // A viewer whose screen went stale: different content, same grid.
      const viewer = new HeadlessScreen(40, 8);
      viewer.write('old scrollback\r\n'.repeat(30));
      viewer.write('\x1b[H\x1b[2Jstale stale stale\r\n\x1b[1;32mgreen junk everywhere');
      const scrollbackBefore = viewer.getRecentText(100);
      viewer.write(source.serializeViewport());

      expect(viewportWithAttrs(viewer)).toEqual(viewportWithAttrs(source));
      expect(viewer.getViewportText()).toBe(source.getViewportText());
      // Scrollback above the viewport is untouched (no lines were pushed).
      const before = scrollbackBefore.split('\n');
      const after = viewer.getRecentText(100).split('\n');
      expect(after.slice(0, after.length - 8)).toEqual(before.slice(0, before.length - 8));
    });

    it('restores a wrapper scroll region so the pinned status row stays put after a resync', () => {
      // AgentCruise: the inner agent owns rows 1..7, the status bar is pinned on row 8.
      const source = new HeadlessScreen(40, 8);
      source.write('\x1b[1;7r');
      for (let i = 1; i <= 7; i++) source.write(`\x1b[${i};1Hline ${i}`);
      source.write('\x1b[8;1HSTATUS');

      // Resync: DECSTR resets the viewer's scroll region, then the repaint follows.
      const viewer = new HeadlessScreen(40, 8);
      viewer.write('\x1b[!p\x1b[0m');
      viewer.write(source.serializeViewport());

      // The inner TUI pushes a line into history: newline at its own last row.
      const commit = '\x1b[7;1H\nline 8';
      source.write(commit);
      viewer.write(commit);
      expect(viewer.getViewportText()).toBe(source.getViewportText());
      expect(viewer.getViewportText().split('\n')[7]).toContain('STATUS');
    });
  });
});

