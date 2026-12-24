import { describe, expect, it, vi } from 'vitest';
import {
  detectTerminalLinks, isPlainLinkClick, isTerminalLinkOpenModifier, TerminalLinkClicks,
} from '../src/web/terminalLinks.js';

function texts(line: string) {
  return detectTerminalLinks(line).map((link) => link.text);
}

describe('detectTerminalLinks', () => {
  it('finds an http URL and drops sentence punctuation', () => {
    const links = detectTerminalLinks('Visit https://example.com/a?b=1.');
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
      kind: 'url',
      url: 'https://example.com/a?b=1',
      text: 'https://example.com/a?b=1',
      start: 6,
      end: 31,
    });
  });

  it('keeps balanced parentheses inside a URL', () => {
    expect(texts('see https://en.wikipedia.org/wiki/Foo_(bar) now')).toEqual([
      'https://en.wikipedia.org/wiki/Foo_(bar)',
    ]);
  });

  it('finds absolute, home, relative, and bare file paths', () => {
    const links = detectTerminalLinks(
      'at /Users/me/project/src/App.tsx:42:7, ~/notes/todo.md, ./README.md and package.json',
    );
    expect(links.map((link) => [link.kind, link.path, link.line, link.column])).toEqual([
      ['file', '/Users/me/project/src/App.tsx', 42, 7],
      ['file', '~/notes/todo.md', undefined, undefined],
      ['file', './README.md', undefined, undefined],
      ['file', 'package.json', undefined, undefined],
    ]);
  });

  it('links dotfiles such as .env and .gitignore', () => {
    expect(texts('copy .env and .gitignore')).toEqual(['.env', '.gitignore']);
  });

  it('does not double-link the path portion of a URL', () => {
    const links = detectTerminalLinks('https://github.com/owner/repo/blob/main/src/index.ts');
    expect(links).toHaveLength(1);
    expect(links[0].kind).toBe('url');
  });

  it('links a directory path without a file extension', () => {
    expect(detectTerminalLinks('cd /tmp/swarmie-fixtures').map((link) => link.path)).toEqual([
      '/tmp/swarmie-fixtures',
    ]);
  });

  it('recognises Windows drive paths', () => {
    expect(detectTerminalLinks('C:\\Users\\me\\src\\main.ts:9')).toMatchObject([
      { kind: 'file', path: 'C:\\Users\\me\\src\\main.ts', line: 9 },
    ]);
  });

  it('converts file:// URLs to paths', () => {
    expect(detectTerminalLinks('file:///Users/me/notes.md')).toMatchObject([
      { kind: 'file', path: '/Users/me/notes.md' },
    ]);
  });

  it('ignores prose, emails, and version numbers', () => {
    expect(texts('done in 1.2.3, mail me@example.com, see foo.bar')).toEqual([]);
  });

  it('does not join a space-separated path into one link', () => {
    expect(texts('open /tmp/my notes.md')).toEqual(['/tmp/my', 'notes.md']);
  });

  it('requires Cmd on macOS and Ctrl/Cmd elsewhere', () => {
    expect(isTerminalLinkOpenModifier({ metaKey: true, ctrlKey: false }, 'MacIntel')).toBe(true);
    expect(isTerminalLinkOpenModifier({ metaKey: false, ctrlKey: true }, 'MacIntel')).toBe(false);
    expect(isTerminalLinkOpenModifier({ metaKey: false, ctrlKey: true }, 'Linux x86_64')).toBe(true);
    expect(isTerminalLinkOpenModifier({ metaKey: true, ctrlKey: false }, 'Linux x86_64')).toBe(true);
    expect(isTerminalLinkOpenModifier({ metaKey: false, ctrlKey: false }, 'Win32')).toBe(false);
  });
});

describe('TerminalLinkClicks', () => {
  const at = (x: number, button = 0) => ({ clientX: x, clientY: 5, button }) as MouseEvent;

  it('opens the pressed link even when a redraw replaces it before release', () => {
    const clicks = new TerminalLinkClicks();
    const open = vi.fn();
    clicks.hover(open);
    clicks.handleMouseDown(at(10));
    clicks.leave();
    clicks.hover(vi.fn());
    clicks.handleMouseUp(at(11));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('ignores drags, other buttons, and presses outside a link', () => {
    const clicks = new TerminalLinkClicks();
    const open = vi.fn();
    clicks.hover(open);
    clicks.handleMouseDown(at(10));
    clicks.handleMouseUp(at(60));
    clicks.handleMouseDown(at(10, 2));
    clicks.handleMouseUp(at(10, 2));
    clicks.leave();
    clicks.handleMouseDown(at(10));
    clicks.handleMouseUp(at(10));
    expect(open).not.toHaveBeenCalled();
  });

  it('treats only an unmodified first click as plain', () => {
    const plain = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, detail: 1 };
    expect(isPlainLinkClick(plain)).toBe(true);
    expect(isPlainLinkClick({ ...plain, detail: 2 })).toBe(false);
    expect(isPlainLinkClick({ ...plain, shiftKey: true })).toBe(false);
  });
});
