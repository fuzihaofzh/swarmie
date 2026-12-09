import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { parseSshCommand, uploadImageOverSsh } from '../src/server/ssh-paste.js';

describe('parseSshCommand', () => {
  it('finds the destination and keeps the connection options', () => {
    expect(parseSshCommand(['ssh', 'zhfu@sevm14'])).toEqual({ options: [], destination: 'zhfu@sevm14' });
    expect(parseSshCommand(['/usr/bin/ssh', '-p2222', '-i', 'k', '-tt', '-L', '8080:x:80', '-J', 'jump', '-C', 'h', 'ls']))
      .toEqual({ options: ['-p', '2222', '-i', 'k', '-J', 'jump', '-C'], destination: 'h' });
    expect(parseSshCommand(['ssh', '-o', 'Port=22', '--', 'h'])).toEqual({ options: ['-o', 'Port=22'], destination: 'h' });
  });
  it('ignores anything that is not an ssh client', () => {
    expect(parseSshCommand(['zsh'])).toBeNull();
    expect(parseSshCommand(['sshd', 'h'])).toBeNull();
    expect(parseSshCommand(['ssh'])).toBeNull();
    expect(parseSshCommand(['ssh', '-p'])).toBeNull();
  });
});

function fakeSsh(stdout: string, code: number, seen: { args?: string[]; input?: Buffer }) {
  return ((cmd: string, args: string[]) => {
    seen.args = args;
    const child = new EventEmitter() as any;
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    const chunks: Buffer[] = [];
    child.stdin.on('data', (c: Buffer) => chunks.push(c));
    child.stdin.on('finish', () => {
      seen.input = Buffer.concat(chunks);
      if (code === 0) child.stdout.write(stdout); else child.stderr.write('Permission denied (publickey).\n');
      setImmediate(() => child.emit('close', code));
    });
    child.kill = () => {};
    return child;
  }) as any;
}

describe('uploadImageOverSsh', () => {
  it('streams the image to the host without prompting and returns its path there', async () => {
    const seen: { args?: string[]; input?: Buffer } = {};
    const path = await uploadImageOverSsh({ options: ['-p', '2222'], destination: 'u@h' }, 'png', Buffer.from('PNG'), fakeSsh('/home/u/.swarmie/clipboard\n', 0, seen));
    expect(path).toMatch(/^\/home\/u\/\.swarmie\/clipboard\/.+\.png$/);
    expect(seen.input?.toString()).toBe('PNG');
    expect(seen.args?.slice(0, 4)).toEqual(['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8']);
    expect(seen.args).toContain('u@h');
    expect(seen.args?.at(-1)).toContain(path.split('/').pop());
  });
  it('fails instead of returning a path when ssh fails', async () => {
    await expect(uploadImageOverSsh({ options: [], destination: 'h' }, 'png', Buffer.from('x'), fakeSsh('', 255, {})))
      .rejects.toThrow(/Permission denied/);
  });
});
