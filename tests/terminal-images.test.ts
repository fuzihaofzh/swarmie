import { describe, it, expect } from 'vitest';
import { decodeSixel, isReleasableCarry, TerminalImageStreamParser } from '../src/web/terminalImages.js';

describe('TerminalImageStreamParser', () => {
  it('passes plain output through untouched', () => {
    const parser = new TerminalImageStreamParser();
    const data = 'hello\x1b]0;title\x07world';
    const events = parser.push(data);
    expect(events).toEqual([{ text: data }]);
    expect(parser.pending).toBe(0);
  });

  it('assembles an iTerm2 inline file split across writes', () => {
    const parser = new TerminalImageStreamParser();
    const first = parser.push('A\x1b]1337;File=inline=1;wid');
    expect(first).toEqual([{ text: 'A' }]);
    expect(parser.pending).toBeGreaterThan(0);
    const second = parser.push('th=10;height=5;preserveAspectRatio=1:aGVs');
    expect(second).toEqual([]);
    const third = parser.push('bG8=\x07B');
    const image = third.find((event) => 'image' in event);
    expect(image).toBeDefined();
    if (!image || !('image' in image) || image.image.kind !== 'iterm2') throw new Error('expected image');
    expect(Array.from(image.image.bytes)).toEqual([104, 101, 108, 108, 111]);
    expect(image.image.width).toEqual({ unit: 'cells', value: 10 });
    expect(image.image.height).toEqual({ unit: 'cells', value: 5 });
    expect(third[third.length - 1]).toEqual({ text: 'B' });
  });

  it('swallows oversized inline files instead of leaking base64 as text', () => {
    const parser = new TerminalImageStreamParser();
    const events = parser.push('\x1b]1337;File=inline=1:!!!not-base64!!!\x07');
    expect(events).toEqual([]);
  });

  it('assembles chunked Kitty transmissions and places them once', () => {
    const parser = new TerminalImageStreamParser();
    const first = parser.push('\x1b_Gf=32,i=7,a=T,m=1;AAAA\x1b\\');
    expect(first).toEqual([]);
    const second = parser.push('\x1b_Gi=7,m=0;BBBB\x1b\\');
    const image = second.find((event) => 'image' in event);
    if (!image || !('image' in image) || image.image.kind !== 'kitty') throw new Error('expected kitty image');
    expect(image.image.imageId).toBe(7);
    const expected = Array.from(atob('AAAABBBB'), (c) => c.charCodeAt(0));
    expect(Array.from(image.image.data ?? [])).toEqual(expected);
  });

  it('reports Kitty deletes', () => {
    const parser = new TerminalImageStreamParser();
    const events = parser.push('\x1b_Ga=d,i=3\x1b\\');
    const image = events.find((event) => 'image' in event);
    if (!image || !('image' in image) || image.image.kind !== 'kitty') throw new Error('expected kitty delete');
    expect(image.image.action).toBe('delete');
    expect(image.image.imageId).toBe(3);
  });

  it('detects the cell-size query across a split', () => {
    const parser = new TerminalImageStreamParser();
    expect(parser.push('\x1b[1')).toEqual([{ text: '\x1b[1' }]);
    const events = parser.push('6t');
    expect(events).toContainEqual({ query: 'cell-size' });
  });
});

describe('isReleasableCarry', () => {
  it('releases bare control prefixes but never a stalled image payload', () => {
    expect(isReleasableCarry('\x1b')).toBe(true);
    expect(isReleasableCarry('\x1b[')).toBe(true);
    expect(isReleasableCarry('\x1b[16')).toBe(true);
    expect(isReleasableCarry('\x1b]1337;File=inline=1:aGVsbG8=')).toBe(false);
    expect(isReleasableCarry('\x1b_Gf=32,i=1;AAAA')).toBe(false);
    expect(isReleasableCarry('\x1bPq#0;2;1;2;3')).toBe(false);
  });
});

describe('decodeSixel', () => {
  it('decodes a solid band', () => {
    const image = decodeSixel('q#0;2;100;0;0~');
    expect(image).not.toBeNull();
    expect(image?.width).toBe(1);
    expect(image?.height).toBe(6);
    expect(Array.from(image?.rgba.slice(0, 4) ?? [])).toEqual([255, 0, 0, 255]);
  });

  it('honours carriage returns and repeat counts', () => {
    const image = decodeSixel('q#1;2;0;100;0!2~');
    expect(image?.width).toBe(2);
    expect(image?.height).toBe(6);
    expect(Array.from(image?.rgba.slice(0, 4) ?? [])).toEqual([0, 255, 0, 255]);
    expect(Array.from(image?.rgba.slice(4, 8) ?? [])).toEqual([0, 255, 0, 255]);
  });

  it('returns null for an empty or unlit image', () => {
    expect(decodeSixel('q')).toBeNull();
    expect(decodeSixel('q#0;2;100;0;0')).toBeNull();
  });
});
