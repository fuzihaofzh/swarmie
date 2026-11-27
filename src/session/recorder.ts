import { createWriteStream, mkdirSync, existsSync, openSync, type WriteStream } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { NormalizedEvent } from '../adapters/types.js';
import type { Session } from './session.js';

export class SessionRecorder {
  private stream: WriteStream;
  private startTime: number;
  private closed = false;
  private readonly onEvent = (event: NormalizedEvent) => this.recordEvent(event);
  readonly filePath: string;

  constructor(recordDir: string, private readonly session: Session) {
    if (!existsSync(recordDir)) {
      mkdirSync(recordDir, { recursive: true, mode: 0o700 });
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    // Keep display names in the header. Filename components cannot contain path
    // separators, control characters, or Windows reserved syntax. Bound UTF-8 size.
    const name = Array.from(session.name).slice(0, 40).join('').replace(/[^\p{L}\p{N}_-]/gu, '_') || 'recording';
    const filename = `session-${name}-${timestamp}-${randomUUID()}.jsonl`;
    this.filePath = join(recordDir, filename);
    // Exclusive creation prevents following an existing symlink or appending to
    // another recording; explicit mode also protects files in a shared recordDir.
    const fd = openSync(this.filePath, 'wx', 0o600);
    this.stream = createWriteStream(this.filePath, { fd, autoClose: true });
    this.stream.on('error', () => {
      this.closed = true;
      session.off('event', this.onEvent);
      console.error('[swarmie] Recording stopped: unable to write recording file');
    });
    this.startTime = Date.now();

    // Write header
    this.writeLine({
      _type: 'recording:header',
      version: 1,
      sessionId: session.id,
      sessionName: session.name,
      tool: session.info.tool,
      startTime: this.startTime,
      cwd: session.info.cwd,
    });

    // Subscribe to session events
    session.on('event', this.onEvent);
  }

  private recordEvent(event: NormalizedEvent): void {
    this.writeLine({
      _type: 'event',
      offset: event.timestamp - this.startTime,
      event,
    });
  }

  private writeLine(data: unknown): void {
    if (this.closed) return;
    this.stream.write(JSON.stringify(data) + '\n');
  }

  close(): void {
    if (this.closed) return;
    this.writeLine({
      _type: 'recording:footer',
      endTime: Date.now(),
      durationMs: Date.now() - this.startTime,
    });
    this.closed = true;
    this.session.off('event', this.onEvent);
    this.stream.end();
  }
}
