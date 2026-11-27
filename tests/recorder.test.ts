import { EventEmitter, once } from 'node:events';
import { mkdirSync, readFileSync, statSync, type WriteStream } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { getConfigDir } from '../src/cli/config.js';
import { SessionRecorder } from '../src/session/recorder.js';
import type { Session } from '../src/session/session.js';

function fakeSession(name: string): Session {
  return Object.assign(new EventEmitter(), { id: 'record-test', name, info: { tool: 'test', cwd: '/test' } }) as Session;
}

async function finish(recorder: SessionRecorder) {
  const stream = (recorder as unknown as { stream: WriteStream }).stream;
  const finished = once(stream, 'finish');
  recorder.close();
  await finished;
}

describe('recording security', () => {
  it('keeps traversal names inside the recording directory while preserving the display name', async () => {
    const dir = join(getConfigDir(), 'recordings');
    mkdirSync(dir, { recursive: true });
    const recorder = new SessionRecorder(dir, fakeSession('../escaped'));
    await finish(recorder);
    expect(dirname(recorder.filePath)).toBe(dir);
    expect(JSON.parse(readFileSync(recorder.filePath, 'utf8').split('\n')[0]).sessionName).toBe('../escaped');
  });

  it('creates private, unique files for simultaneous recordings with the same name', async () => {
    const dir = join(getConfigDir(), 'private-recordings');
    const a = new SessionRecorder(dir, fakeSession('same'));
    const b = new SessionRecorder(dir, fakeSession('same'));
    await Promise.all([finish(a), finish(b)]);
    expect(a.filePath).not.toBe(b.filePath);
    if (process.platform !== 'win32') {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(a.filePath).mode & 0o777).toBe(0o600);
    }
  });

  it('handles Windows separators, control characters, and long Unicode names as filenames', async () => {
    const dir = join(getConfigDir(), 'portable-recordings');
    for (const name of ['..\\escaped', 'CON:<bad>\0', '会话'.repeat(200)]) {
      const recorder = new SessionRecorder(dir, fakeSession(name));
      await finish(recorder);
      expect(dirname(recorder.filePath)).toBe(dir);
      expect(JSON.parse(readFileSync(recorder.filePath, 'utf8').split('\n')[0]).sessionName).toBe(name);
    }
  });

  it('detaches on close and handles write failures without uncaught stream errors', async () => {
    const dir = join(getConfigDir(), 'closed-recordings');
    const session = fakeSession('closed');
    const recorder = new SessionRecorder(dir, session);
    await finish(recorder);
    recorder.close();
    expect(session.listenerCount('event')).toBe(0);
    const failed = new SessionRecorder(dir, session);
    const stream = (failed as unknown as { stream: WriteStream }).stream;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const closed = new Promise<void>((resolve) => stream.once('close', resolve));
      stream.destroy(new Error('disk full'));
      await closed;
      expect(session.listenerCount('event')).toBe(0);
      expect(() => failed.close()).not.toThrow();
      expect(log).toHaveBeenCalled();
    } finally { log.mockRestore(); }
  });
});
