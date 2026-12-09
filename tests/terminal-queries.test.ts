import { describe, expect, it } from 'vitest';
import { Terminal } from '@xterm/headless';
import { HeadlessScreen } from '../src/adapters/screen.js';
import {
  AlternateScreenStreamFilter,
  protectStatusLineRedraws,
  preserveReplayedScrollback,
  stripDeviceQueries,
  stripAlternateScreen,
  installAlternateScreenSnapshot,
} from '../src/web/terminalQueries.js';

// Filter output is a raw latin1 byte string (UTF-8 still encoded), exactly as
// the browser pipeline hands it to its UTF-8 decoder, so write it as bytes.
function writeTerm(term: Terminal, data: string): Promise<void> {
  const bytes = Uint8Array.from(data, (ch) => ch.charCodeAt(0));
  return new Promise((resolve) => term.write(bytes, resolve));
}

function utf8(text: string): string {
  return String.fromCharCode(...new TextEncoder().encode(text));
}

function screenText(term: Terminal): string[] {
  const b = term.buffer.active;
  return Array.from({ length: term.rows }, (_, y) => b.getLine(b.baseY + y)!.translateToString(true).trimEnd());
}

describe('terminal escape preprocessing', () => {
  it('retains fetched history across split ED(3), while live clears still work', async () => {
    const term = new Terminal({ cols: 40, rows: 5, scrollback: 1000, allowProposedApi: true });
    let replaying = true;
    preserveReplayedScrollback(term.parser, () => replaying);
    const write = (data: string) => new Promise<void>((resolve) => term.write(data, resolve));
    try {
      await write(Array.from({ length: 50 }, (_, i) => `OLDER ${i}\r\n`).join(''));
      const baseY = term.buffer.active.baseY;
      await write('\x1b[2J\x1b[');
      await write('3J\x1b[HRECENT');
      expect(term.buffer.active.baseY).toBe(baseY);
      expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe('OLDER 0');
      expect(term.buffer.active.getLine(baseY)?.translateToString(true)).toBe('RECENT');
      replaying = false;
      await write('\x1b[3J');
      expect(term.buffer.active.baseY).toBe(0);
      expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe('RECENT');
    } finally {
      term.dispose();
    }
  });

  it('lets an agent replace a narrow replayed transcript during resize reflow', async () => {
    const term = new Terminal({ cols: 80, rows: 5, scrollback: 1000, allowProposedApi: true });
    preserveReplayedScrollback(term.parser, () => true, () => true);
    const write = (data: string) => new Promise<void>((resolve) => term.write(data, resolve));
    try {
      await write(Array.from({ length: 20 }, (_, i) => `PHONE ${i}\r\n`).join(''));
      expect(term.buffer.active.baseY).toBeGreaterThan(0);

      const resizeClear = '\x1b[?2026l\x1b[r\x1b[0m\x1b[H\x1b[2J\x1b[3J\x1b[H';
      // Exercise parser-level recognition across every possible write split.
      for (const byte of resizeClear) await write(byte);
      await write('DESKTOP REFLOW');

      expect(term.buffer.active.baseY).toBe(0);
      expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe('DESKTOP REFLOW');
      expect(Array.from({ length: term.buffer.active.length }, (_, i) =>
        term.buffer.active.getLine(i)?.translateToString(true) ?? '',
      ).join('\n')).not.toContain('PHONE');
    } finally {
      term.dispose();
    }
  });

  it('does not treat an ordinary replayed clear as agent resize reflow', async () => {
    const term = new Terminal({ cols: 40, rows: 5, scrollback: 1000, allowProposedApi: true });
    preserveReplayedScrollback(term.parser, () => true, () => true);
    const write = (data: string) => new Promise<void>((resolve) => term.write(data, resolve));
    try {
      await write(Array.from({ length: 20 }, (_, i) => `OLDER ${i}\r\n`).join(''));
      const baseY = term.buffer.active.baseY;
      await write('\x1b[r\x1b[0m\x1b[H\x1b[2J\x1b[3J\x1b[HRECENT');

      expect(term.buffer.active.baseY).toBe(baseY);
      expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe('OLDER 0');
    } finally {
      term.dispose();
    }
  });

  it('keeps short in-viewport status line redraws unchanged', () => {
    const seq = '\x1b[s\x1b[10;1H\x1b[2K\x1b[7mready\x1b[0m\x1b[u';

    expect(protectStatusLineRedraws(seq, 80, 24)).toBe(seq);
  });

  it('disables autowrap around stale-width saved-cursor status redraws', () => {
    const body = `\x1b[7m${'Claude streaming response... '.repeat(6)}\x1b[0m`;
    const seq = `before\x1b[s\x1b[50;1H\x1b[2K${body}\x1b[uafter`;

    expect(protectStatusLineRedraws(seq, 80, 24)).toBe(
      `before\x1b[s\x1b[50;1H\x1b[2K\x1b[?7l${body}\x1b[?7h\x1b[uafter`,
    );
  });

  it('strips replayed terminal device queries', () => {
    expect(stripDeviceQueries('a\x1b[6nb\x1b[>0cc\x1b]10;?\x07d')).toBe('abcd');
  });

  it('strips alternate-screen switches so full-screen output stays in scrollback', () => {
    // enter (1049h) … content … leave (1049l) → both switches removed
    expect(stripAlternateScreen('\x1b[?1049hHELLO\x1b[?1049l')).toBe('HELLO');
    // legacy 1047 and bare 47 variants, enter + leave
    expect(stripAlternateScreen('\x1b[?1047hx\x1b[?1047l')).toBe('x');
    expect(stripAlternateScreen('\x1b[?47hy\x1b[?47l')).toBe('y');
  });

  it('leaves the save/restore-cursor (1048) and other DEC modes untouched', () => {
    // 1048 (save cursor) and 25 (cursor visibility) must survive — only the
    // buffer-switch modes are stripped.
    const seq = '\x1b[?1048h\x1b[?25lvim\x1b[?25h\x1b[?1048l';
    expect(stripAlternateScreen(seq)).toBe(seq);
  });

  it('returns input unchanged when there is no escape byte', () => {
    expect(stripAlternateScreen('plain text, no escapes')).toBe('plain text, no escapes');
  });

  it('emulates alternate-screen toggles across every possible stream split', async () => {
    const sequence = 'before\x1b[?1049hinside\x1b[?1049lafter';
    for (let split = 1; split < sequence.length; split++) {
      const term = new Terminal({ cols: 20, rows: 4, scrollback: 100, allowProposedApi: true });
      const filter = new AlternateScreenStreamFilter();
      const hook = installAlternateScreenSnapshot(term, filter);
      await writeTerm(term, filter.write(sequence.slice(0, split)));
      await writeTerm(term, filter.write(sequence.slice(split)));
      expect(screenText(term), `split at byte ${split}`).toEqual(['beforeafter', '', '', '']);
      expect(term.buffer.active.type).toBe('normal');
      hook.dispose();
    }
  });

  it('restores the screen under a transient overlay such as a config panel', async () => {
    const term = new Terminal({ cols: 30, rows: 6, scrollback: 100, allowProposedApi: true });
    const filter = new AlternateScreenStreamFilter();
    const hook = installAlternateScreenSnapshot(term, filter);
    await writeTerm(term, filter.write('\x1b[1;32mgreen\x1b[0m line\r\nwaiting...\r\n$ '));
    const before = screenText(term);
    await writeTerm(term, filter.write('\x1b[?1049h\x1b[HPANEL loops 1\r\nPANEL delay 2'));
    expect(screenText(term)[0]).toBe('PANEL loops 1');
    await writeTerm(term, filter.write('\x1b[?1049l'));
    expect(screenText(term)).toEqual(before);
    expect(term.buffer.active.cursorY).toBe(2);
    expect(term.buffer.active.cursorX).toBe(2);
    const cell = term.buffer.active.getLine(term.buffer.active.baseY)!.getCell(0)!;
    expect(cell.isBold()).toBeTruthy();
    expect(cell.getFgColor()).toBe(2);
    await writeTerm(term, filter.write('next'));
    expect(screenText(term)[2]).toBe('$ next');
    hook.dispose();
  });

  it('restores the screen under an overlay whose snapshot a resync threw away', async () => {
    // AgentCruise's config panel is open (server mirror on the alternate screen)
    // when the browser resyncs: the filter is reset and its snapshot is gone.
    // The server's repaint must hand back the normal screen too, or closing the
    // panel leaves it painted over the agent until the next full reload.
    const source = new HeadlessScreen(30, 6);
    source.write('\x1b[1;32magent\x1b[0m output\r\nidle prompt > ');
    source.write('\x1b[?1049h\x1b[HPANEL loops 1\r\nPANEL delay 2');

    const term = new Terminal({ cols: 30, rows: 6, scrollback: 100, allowProposedApi: true });
    const filter = new AlternateScreenStreamFilter();
    const hook = installAlternateScreenSnapshot(term, filter);
    await writeTerm(term, filter.write('stale before the gap'));
    filter.reset(); // resync
    await writeTerm(term, filter.write(utf8(source.serializeViewport())));
    expect(screenText(term).slice(0, 2)).toEqual(['PANEL loops 1', 'PANEL delay 2']);

    await writeTerm(term, filter.write('\x1b[?1049l')); // panel closes; the agent stays idle
    source.write('\x1b[?1049l');
    expect(screenText(term)).toEqual(source.getViewportText().split('\n').map((l) => l.trimEnd()));
    expect(screenText(term)[0]).toBe('agent output');
    expect(term.buffer.active.getLine(term.buffer.active.baseY)!.getCell(0)!.getFgColor()).toBe(2);
    hook.dispose();
    source.dispose();
  });

  it('restores wide CJK text under an overlay byte-for-byte', async () => {
    const term = new Terminal({ cols: 30, rows: 4, scrollback: 100, allowProposedApi: true });
    const filter = new AlternateScreenStreamFilter();
    const hook = installAlternateScreenSnapshot(term, filter);
    await writeTerm(term, filter.write(utf8('提示：运行中按 Ctrl+] 打开\r\n执行次数: 1 | 间隔: 1秒\r\n')));
    const before = screenText(term);
    await writeTerm(term, filter.write(utf8('\x1b[?1049h面板 第 1 轮')));
    await writeTerm(term, filter.write('\x1b[?1049l'));
    expect(screenText(term)).toEqual(before);
    expect(screenText(term)[0]).toBe('提示：运行中按 Ctrl+] 打开');
    hook.dispose();
  });

  it('keeps full-screen output that scrolled off in scrollback', async () => {
    const term = new Terminal({ cols: 30, rows: 5, scrollback: 1000, allowProposedApi: true });
    const filter = new AlternateScreenStreamFilter();
    const hook = installAlternateScreenSnapshot(term, filter);
    await writeTerm(term, filter.write('shell prompt\r\n$ tmux'));
    await writeTerm(term, filter.write('\x1b[?1049h'));
    for (let i = 0; i < 40; i++) await writeTerm(term, filter.write(`tmux line ${i}\r\n`));
    expect(term.buffer.active.type).toBe('normal');
    const all = Array.from({ length: term.buffer.active.length }, (_, y) =>
      term.buffer.active.getLine(y)!.translateToString(true));
    expect(all).toContain('tmux line 0');
    await writeTerm(term, filter.write('\x1b[?1049l'));
    expect(screenText(term).slice(0, 2)).toEqual(['shell prompt', '$ tmux']);
    hook.dispose();
  });

  it('lets a momentary switch within one chunk use the real alternate buffer', () => {
    const filter = new AlternateScreenStreamFilter();
    const seq = 'a\x1b[?1049hframe\x1b[?1049lb';
    expect(filter.write(seq)).toBe(seq);
  });

  it('releases a partial toggle unchanged when filtering is disabled', () => {
    const filter = new AlternateScreenStreamFilter();
    expect(filter.write('\x1b[?10')).toBe('');
    expect(filter.write('49htext', false)).toBe('\x1b[?1049htext');
  });
});
