import { rmSync } from 'node:fs';
import WebSocket from 'ws';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { parseServerAddress } from '../src/ipc/ws-client.js';
import { RemoteAdapter } from '../src/adapters/remote.js';
import { SessionManager } from '../src/session/manager.js';
import { createServer } from '../src/server/index.js';
import { isLoopbackAddress } from '../src/server/websocket.js';
import { getConfigDir } from '../src/cli/config.js';

const TEST_PASSWORD = 'ws-test-secret';
let WS_TOKEN: string;
let WS_PROTOCOL: string;

function parseObservabilityLogs(calls: unknown[][]): Array<Record<string, unknown>> {
  const parsed: Array<Record<string, unknown>> = [];
  for (const call of calls) {
    const line = call
      .map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg)))
      .join(' ');
    const jsonStart = line.indexOf('{');
    if (jsonStart < 0) continue;
    try {
      const payload = JSON.parse(line.slice(jsonStart)) as Record<string, unknown>;
      if ('event' in payload && 'request_id' in payload && 'session_id' in payload && 'error_code' in payload) {
        parsed.push(payload);
      }
    } catch {
      // Ignore non-JSON logs
    }
  }
  return parsed;
}

async function waitForSocketOpen(ws: WebSocket): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WebSocket open timeout')), 3000);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe('parseServerAddress', () => {
  it('parses host:port', () => {
    expect(parseServerAddress('192.168.1.10:3200')).toBe('ws://192.168.1.10:3200/ws');
  });

  it('parses localhost:port', () => {
    expect(parseServerAddress('localhost:3200')).toBe('ws://localhost:3200/ws');
  });

  it('parses ws:// URL', () => {
    expect(parseServerAddress('ws://example.com:3200')).toBe('ws://example.com:3200/ws');
  });

  it('parses ws:// URL with existing path', () => {
    expect(parseServerAddress('ws://example.com:3200/custom')).toBe('ws://example.com:3200/custom');
  });

  it('parses http:// URL and converts to ws://', () => {
    expect(parseServerAddress('http://example.com:3200')).toBe('ws://example.com:3200/ws');
  });

  it('parses https:// URL and converts to wss://', () => {
    expect(parseServerAddress('https://example.com:3200')).toBe('wss://example.com:3200/ws');
  });

  it('parses wss:// URL', () => {
    // Port 443 is the default for wss, so URL normalizes it away
    expect(parseServerAddress('wss://example.com:443')).toBe('wss://example.com/ws');
    expect(parseServerAddress('wss://example.com:4443')).toBe('wss://example.com:4443/ws');
  });
});

describe('WebSocket observability', () => {
  let serverClose: () => Promise<void>;
  let wsUrl: string;
  let manager: SessionManager;
  const sockets = new Set<WebSocket>();

  const trackSocket = (ws: WebSocket): WebSocket => {
    sockets.add(ws);
    ws.once('close', () => {
      sockets.delete(ws);
    });
    return ws;
  };

  beforeAll(async () => {
    manager = new SessionManager();
    const server = await createServer(manager, { port: 0, password: TEST_PASSWORD });
    wsUrl = `${server.address.replace(/^http/, 'ws')}/ws`;
    serverClose = server.close;
    const login = await fetch(`${server.address}/api/auth`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: TEST_PASSWORD }),
    });
    expect(login.status).toBe(200);
    WS_TOKEN = (await login.json()).token;
    WS_PROTOCOL = `swarmie-token.${WS_TOKEN}`;
  });

  afterAll(async () => {
    const remaining = [...sockets];
    for (const ws of remaining) {
      if (ws.readyState !== WebSocket.CLOSED) {
        ws.terminate();
      }
    }
    await Promise.all(
      remaining.map(
        (ws) =>
          new Promise<void>((resolve) => {
            if (ws.readyState === WebSocket.CLOSED) {
              resolve();
              return;
            }
            ws.once('close', () => resolve());
          }),
      ),
    );
    await serverClose();
  });

  it('broadcasts tab order to other dashboards and restores it on reconnect', async () => {
    const ids = ['tab-a', 'tab-b', 'tab-c'];
    for (const id of ids) {
      manager.addSession(id, id, new RemoteAdapter({ sessionId: id, toolArgs: [] }, {
        name: 'codex', displayName: 'Codex', icon: '', command: 'codex', supportsStructured: true,
      }));
    }
    const connect = async () => {
      const ws = trackSocket(new WebSocket(wsUrl, [WS_PROTOCOL]));
      const messages: Array<{ type: string; ids?: string[]; tabOrder?: string[] }> = [];
      ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
      await waitForSocketOpen(ws);
      ws.send(JSON.stringify({ type: 'subscribe:all' }));
      await vi.waitFor(() => expect(messages.some((m) => m.type === 'session:list')).toBe(true));
      return { ws, messages };
    };
    try {
      const desktop = await connect();
      const phone = await connect();
      const reversed = [...ids].reverse();
      desktop.ws.send(JSON.stringify({ type: 'set:tabOrder', ids: ['tab-c', 'tab-a'] }));
      await vi.waitFor(() => expect(phone.messages.find((m) => m.type === 'session:tabOrder')?.ids).toEqual(reversed));
      phone.ws.close();
      const reopened = await connect();
      expect(reopened.messages.find((m) => m.type === 'session:list')?.tabOrder).toEqual(reversed);
      reopened.ws.send(JSON.stringify({ type: 'set:tabOrder', ids }));
      await vi.waitFor(() => expect(desktop.messages.filter((m) => m.type === 'session:tabOrder').at(-1)?.ids).toEqual(ids));
      desktop.ws.close();
      reopened.ws.close();
    } finally {
      for (const id of ids) manager.removeSession(id);
    }
  });

  it('shares the PTY grid and releases a phone size on unsubscribe without closing its socket', async () => {
    const id = 'size-desktop-phone';
    const adapter = new RemoteAdapter({ sessionId: id, toolArgs: [] }, {
      name: 'codex', displayName: 'Codex', icon: '', command: 'codex', supportsStructured: true,
    });
    const resize = vi.fn();
    adapter.onResize = resize;
    manager.addSession(id, id, adapter).start();
    const desktop = trackSocket(new WebSocket(`${wsUrl}?terminal=1`, [WS_PROTOCOL]));
    const phone = trackSocket(new WebSocket(`${wsUrl}?terminal=1`, [WS_PROTOCOL]));
    const desktopMessages: Array<Record<string, unknown>> = [];
    desktop.on('message', (data, binary) => { if (!binary) desktopMessages.push(JSON.parse(data.toString())); });
    await Promise.all([waitForSocketOpen(desktop), waitForSocketOpen(phone)]);
    const send = (ws: WebSocket, message: Record<string, unknown>) => ws.send(JSON.stringify({ sessionId: id, ...message }));
    try {
      send(desktop, { type: 'subscribe' });
      send(desktop, { type: 'resize', cols: 140, rows: 45 });
      // Two sockets have no ordering between them: let the desktop's size land
      // first, or the phone's resize can be handled before it and lose.
      await vi.waitFor(() => expect(resize).toHaveBeenLastCalledWith(140, 45));
      send(phone, { type: 'subscribe' });
      send(phone, { type: 'resize', cols: 35, rows: 18 });
      await vi.waitFor(() => expect(resize).toHaveBeenLastCalledWith(35, 18));
      await vi.waitFor(() => expect(desktopMessages).toContainEqual({ type: 'terminal:size', sessionId: id, cols: 35, rows: 18 }));

      // Using the desktop again takes the grid back while the phone stays attached.
      send(desktop, { type: 'claim:size' });
      await vi.waitFor(() => expect(resize).toHaveBeenLastCalledWith(140, 45));
      // A resize from the idle phone (URL bar) must not steal it back...
      send(phone, { type: 'resize', cols: 35, rows: 17 });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(resize).toHaveBeenLastCalledWith(140, 45);
      // ...but typing on the phone does.
      send(phone, { type: 'input', data: 'x' });
      await vi.waitFor(() => expect(resize).toHaveBeenLastCalledWith(35, 17));
      send(phone, { type: 'resize', cols: 35, rows: 18 });
      await vi.waitFor(() => expect(resize).toHaveBeenLastCalledWith(35, 18));

      // A departing viewer's size is released after a grace period (it may be
      // a reload or a quick tab switch coming straight back).
      send(phone, { type: 'unsubscribe' });
      await vi.waitFor(() => expect(resize).toHaveBeenLastCalledWith(140, 45), { timeout: 5000 });
      expect(phone.readyState).toBe(WebSocket.OPEN);
      await vi.waitFor(() => expect(desktopMessages).toContainEqual({ type: 'terminal:size', sessionId: id, cols: 140, rows: 45 }));

      // Returning to the phone must send its saved desired size again.
      send(phone, { type: 'subscribe' });
      send(phone, { type: 'resize', cols: 35, rows: 18 });
      await vi.waitFor(() => expect(resize).toHaveBeenLastCalledWith(35, 18));
      phone.close();
      await vi.waitFor(() => expect(resize).toHaveBeenLastCalledWith(140, 45), { timeout: 5000 });
    } finally {
      desktop.close();
      phone.close();
    }
  }, 15000);

  it('finishes a mid-stream initial replay with a mirror repaint that restores the scroll region', async () => {
    const make = (sessionId: string) => {
      const adapter = new RemoteAdapter({ sessionId, toolArgs: [], cwd: '/tmp' }, {
        name: 'codex', displayName: 'Codex', icon: 'C', command: 'codex', supportsStructured: true,
      });
      manager.addSession(sessionId, sessionId, adapter, { cwd: '/tmp', hostname: 'test-host' });
      const push = (text: string, index: number) => adapter.pushEvent({
        type: 'raw:output', sessionId, timestamp: Date.now() + index,
        data: { data: Buffer.from(text).toString('base64') },
      });
      return push;
    };
    // What a fresh viewer receives: JSON batches and binary frames, in order.
    const subscribeFresh = async (sessionId: string) => {
      const ws = trackSocket(new WebSocket(`${wsUrl}?terminal=1`, [WS_PROTOCOL]));
      const received: Array<{ kind: 'batch' } | { kind: 'binary'; frame: Buffer }> = [];
      ws.on('message', (raw: WebSocket.RawData, isBinary: boolean) => {
        if (isBinary) received.push({ kind: 'binary', frame: raw as Buffer });
        else if ((JSON.parse(raw.toString()) as { type?: string }).type === 'event:batch') received.push({ kind: 'batch' });
      });
      await waitForSocketOpen(ws);
      ws.send(JSON.stringify({ type: 'subscribe', sessionId }));
      await new Promise((resolve) => setTimeout(resolve, 600));
      ws.close();
      return received;
    };

    // A wrapper pins a status line: scroll region 1..23 of 24 rows, set once at
    // the start, then far more output than the initial replay carries.
    const longId = `replay-long-${Date.now()}`;
    const pushLong = make(longId);
    pushLong('\x1b7\x1b[1;23r\x1b8', 0);
    for (let i = 1; i <= 12; i++) pushLong(`${'x'.repeat(100 * 1024)}\r\n`, i);
    const long = await subscribeFresh(longId);
    const batches = long.filter((m) => m.kind === 'batch').length;
    expect(batches).toBeGreaterThan(0);
    const last = long[long.length - 1];
    expect(last?.kind).toBe('binary');
    const frame = (last as { frame: Buffer }).frame;
    expect(frame[0]).toBe(0x03);
    expect(frame.subarray(2 + frame[1]).toString('utf8')).toContain('\x1b[1;23r');

    // A short session replays from byte 0, which already sets everything up.
    const shortId = `replay-short-${Date.now()}`;
    const pushShort = make(shortId);
    pushShort('\x1b7\x1b[1;23r\x1b8hello', 0);
    const short = await subscribeFresh(shortId);
    expect(short.some((m) => m.kind === 'binary')).toBe(false);
  });

  it('keeps the grid when a viewer leaves and comes straight back (page reload, quick tab switch)', async () => {
    const id = 'size-reload';
    const adapter = new RemoteAdapter({ sessionId: id, toolArgs: [] }, {
      name: 'codex', displayName: 'Codex', icon: '', command: 'codex', supportsStructured: true,
    });
    const resize = vi.fn();
    adapter.onResize = resize;
    manager.addSession(id, id, adapter).start();
    const desktop = trackSocket(new WebSocket(`${wsUrl}?terminal=1`, [WS_PROTOCOL]));
    const big = trackSocket(new WebSocket(`${wsUrl}?terminal=1`, [WS_PROTOCOL]));
    await Promise.all([waitForSocketOpen(desktop), waitForSocketOpen(big)]);
    const send = (ws: WebSocket, message: Record<string, unknown>) => ws.send(JSON.stringify({ sessionId: id, ...message }));
    try {
      // An idle larger viewer stays attached (like the CLI's own terminal).
      send(big, { type: 'subscribe' });
      send(big, { type: 'resize', cols: 160, rows: 45 });
      // No ordering across sockets: let the big viewer's size land first.
      await vi.waitFor(() => expect(resize).toHaveBeenLastCalledWith(160, 45));
      send(desktop, { type: 'subscribe' });
      send(desktop, { type: 'resize', cols: 108, rows: 35 });
      await vi.waitFor(() => expect(resize).toHaveBeenLastCalledWith(108, 35));
      const calls = resize.mock.calls.length;

      // Reload: the socket goes away and a new one returns with the same size.
      desktop.close();
      await new Promise((resolve) => setTimeout(resolve, 800));
      const again = trackSocket(new WebSocket(`${wsUrl}?terminal=1`, [WS_PROTOCOL]));
      await waitForSocketOpen(again);
      send(again, { type: 'subscribe' });
      send(again, { type: 'resize', cols: 108, rows: 35 });
      await new Promise((resolve) => setTimeout(resolve, 3500));
      // No 160x45 -> 108x35 round trip: each resize makes the TUI redraw and
      // resets the terminal's scroll region.
      expect(resize.mock.calls.length).toBe(calls);
      again.close();
    } finally {
      desktop.close();
      big.close();
    }
  }, 15000);

  it('cancels a queued resize when the last viewer leaves and ignores invalid dimensions', async () => {
    const id = 'size-pending';
    const adapter = new RemoteAdapter({ sessionId: id, toolArgs: [] }, {
      name: 'codex', displayName: 'Codex', icon: '', command: 'codex', supportsStructured: true,
    });
    const resize = vi.fn();
    adapter.onResize = resize;
    manager.addSession(id, id, adapter).start();
    const ws = trackSocket(new WebSocket(`${wsUrl}?terminal=1`, [WS_PROTOCOL]));
    await waitForSocketOpen(ws);
    try {
      ws.send(JSON.stringify({ type: 'subscribe', sessionId: id }));
      ws.send(JSON.stringify({ type: 'resize', sessionId: id, cols: 35, rows: 18 }));
      ws.send(JSON.stringify({ type: 'unsubscribe', sessionId: id }));
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(resize).not.toHaveBeenCalled();
      ws.send(JSON.stringify({ type: 'resize', sessionId: id, cols: -1, rows: 18 }));
      ws.send(JSON.stringify({ type: 'resize', sessionId: id, cols: 35.5, rows: 18 }));
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(resize).not.toHaveBeenCalled();
    } finally {
      ws.close();
    }
  });

  it('logs ws connect/disconnect with required fields', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const ws = trackSocket(new WebSocket(wsUrl, [WS_PROTOCOL]));
      await waitForSocketOpen(ws);

      ws.close();
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
      });
      await new Promise((resolve) => setTimeout(resolve, 20));

      const logs = parseObservabilityLogs(errorSpy.mock.calls as unknown[][]);
      const connectLog = logs.find((log) => log.event === 'ws.connect');
      const disconnectLog = logs.find((log) => log.event === 'ws.disconnect');

      expect(connectLog).toBeDefined();
      expect(disconnectLog).toBeDefined();
      expect(typeof connectLog?.request_id).toBe('string');
      expect(typeof disconnectLog?.request_id).toBe('string');
      expect(connectLog?.error_code).toBeNull();
      expect(disconnectLog?.error_code).toBeNull();
      expect(connectLog?.session_id).toBeNull();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('logs WS_CLIENT_DISCONNECTED on remote CLI abnormal disconnect', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sessionId = `remote-${Date.now()}`;
    try {
      const ws = trackSocket(new WebSocket(wsUrl, [WS_PROTOCOL]));
      await waitForSocketOpen(ws);

      ws.send(JSON.stringify({
        type: 'register',
        sessionId,
        name: 'Remote Test Session',
        tool: 'codex',
        adapterInfo: {
          name: 'codex',
          displayName: 'Codex',
          icon: 'C',
          command: 'codex',
          supportsStructured: true,
        },
        cwd: '/tmp',
        hostname: 'test-host',
      }));

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Remote register timeout')), 3000);
        const onMessage = (raw: WebSocket.RawData) => {
          try {
            const payload = JSON.parse(raw.toString()) as { type?: string; sessionId?: string };
            if (payload.type === 'registered' && payload.sessionId === sessionId) {
              clearTimeout(timer);
              ws.off('message', onMessage);
              resolve();
            }
          } catch {
            // Ignore non-JSON payloads
          }
        };
        ws.on('message', onMessage);
        ws.once('error', (err) => {
          clearTimeout(timer);
          ws.off('message', onMessage);
          reject(err);
        });
      });

      ws.terminate();
      await new Promise((resolve) => setTimeout(resolve, 50));

      const logs = parseObservabilityLogs(errorSpy.mock.calls as unknown[][]);
      const disconnectLog = [...logs]
        .reverse()
        .find((log) => log.event === 'ws.disconnect' && log.session_id === sessionId);
      expect(disconnectLog).toBeDefined();
      expect(disconnectLog?.error_code).toBe('WS_CLIENT_DISCONNECTED');
      expect(disconnectLog?.session_id).toBe(sessionId);
      expect(typeof disconnectLog?.request_id).toBe('string');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('logs WS_INVALID_MESSAGE for malformed and unsupported websocket messages', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const ws = trackSocket(new WebSocket(wsUrl, [WS_PROTOCOL]));
      await waitForSocketOpen(ws);

      ws.send('{invalid-json');
      ws.send(JSON.stringify({ type: 'unsupported:message:type' }));
      await new Promise((resolve) => setTimeout(resolve, 30));

      ws.close();
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
      });
      await new Promise((resolve) => setTimeout(resolve, 20));

      const logs = parseObservabilityLogs(errorSpy.mock.calls as unknown[][]);
      const invalidLogs = logs.filter((log) => log.event === 'ws.invalid_message');
      expect(invalidLogs.length).toBeGreaterThanOrEqual(2);
      for (const invalidLog of invalidLogs) {
        expect(invalidLog.error_code).toBe('WS_INVALID_MESSAGE');
        expect(invalidLog.session_id).toBeNull();
        expect(typeof invalidLog.request_id).toBe('string');
      }
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('does not send raw terminal output to subscribe:all clients', async () => {
    const sessionId = `raw-filter-${Date.now()}`;
    const adapter = new RemoteAdapter(
      { sessionId, toolArgs: [], cwd: '/tmp' },
      {
        name: 'codex',
        displayName: 'Codex',
        icon: 'C',
        command: 'codex',
        supportsStructured: true,
      },
    );
    manager.addSession(sessionId, 'Raw Filter Session', adapter, { cwd: '/tmp', hostname: 'test-host' });

    const ws = trackSocket(new WebSocket(wsUrl, [WS_PROTOCOL]));
    const rawMessages: unknown[] = [];
    ws.on('message', (raw: WebSocket.RawData) => {
      try {
        const payload = JSON.parse(raw.toString()) as { type?: string; event?: { type?: string; sessionId?: string } };
        if (payload.type === 'event' && payload.event?.type === 'raw:output' && payload.event.sessionId === sessionId) {
          rawMessages.push(payload);
        }
      } catch {
        // Ignore non-JSON payloads
      }
    });

    await waitForSocketOpen(ws);
    ws.send(JSON.stringify({ type: 'subscribe:all' }));
    await new Promise((resolve) => setTimeout(resolve, 30));

    adapter.pushEvent({
      type: 'raw:output',
      sessionId,
      timestamp: Date.now(),
      data: { data: Buffer.from('background output\n').toString('base64') },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(rawMessages).toHaveLength(0);

    ws.send(JSON.stringify({ type: 'subscribe', sessionId }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    adapter.pushEvent({
      type: 'raw:output',
      sessionId,
      timestamp: Date.now(),
      data: { data: Buffer.from('visible output\n').toString('base64') },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(rawMessages.length).toBeGreaterThan(0);
    const receivedAfterSubscribe = rawMessages.length;

    ws.send(JSON.stringify({ type: 'unsubscribe', sessionId }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    adapter.pushEvent({
      type: 'raw:output',
      sessionId,
      timestamp: Date.now(),
      data: { data: Buffer.from('unsubscribed output\n').toString('base64') },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(rawMessages).toHaveLength(receivedAfterSubscribe);
    ws.close();
    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
    });
  });

  it('filters subscribe replay by raw output offset', async () => {
    const sessionId = `raw-offset-${Date.now()}`;
    const adapter = new RemoteAdapter(
      { sessionId, toolArgs: [], cwd: '/tmp' },
      {
        name: 'codex',
        displayName: 'Codex',
        icon: 'C',
        command: 'codex',
        supportsStructured: true,
      },
    );
    manager.addSession(sessionId, 'Raw Offset Session', adapter, { cwd: '/tmp', hostname: 'test-host' });

    adapter.pushEvent({
      type: 'raw:output',
      sessionId,
      timestamp: Date.now(),
      data: { data: Buffer.from('already rendered\n').toString('base64') },
    });
    adapter.pushEvent({
      type: 'raw:output',
      sessionId,
      timestamp: Date.now() + 1,
      data: { data: Buffer.from('catch up only\n').toString('base64') },
    });

    const session = manager.getSession(sessionId);
    const rawEvents = session?.getRecentEvents().filter((event) => event.type === 'raw:output') ?? [];
    const firstOffset = (rawEvents[0]?.data as { offsetEnd?: number } | undefined)?.offsetEnd;
    expect(typeof firstOffset).toBe('number');

    const ws = trackSocket(new WebSocket(wsUrl, [WS_PROTOCOL]));
    const batchPromise = new Promise<{ events: Array<{ type: string; data: { data: string } }> }>((resolve) => {
      ws.on('message', (raw: WebSocket.RawData) => {
        const payload = JSON.parse(raw.toString()) as {
          type?: string;
          sessionId?: string;
          events?: Array<{ type: string; data: { data: string } }>;
        };
        if (payload.type === 'event:batch' && payload.sessionId === sessionId) {
          resolve({ events: payload.events ?? [] });
        }
      });
    });

    await waitForSocketOpen(ws);
    ws.send(JSON.stringify({ type: 'subscribe', sessionId, fromOffset: firstOffset }));
    const batch = await batchPromise;
    const replayText = batch.events
      .filter((event) => event.type === 'raw:output')
      .map((event) => Buffer.from(event.data.data, 'base64').toString('utf-8'))
      .join('');

    expect(replayText).not.toContain('already rendered');
    expect(replayText).toContain('catch up only');
    ws.close();
    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
    });
  });

  it('jumps a terminal to the live edge instead of replaying a large catch-up gap', async () => {
    const sessionId = `raw-ring-${Date.now()}`;
    const adapter = new RemoteAdapter(
      { sessionId, toolArgs: [], cwd: '/tmp' },
      {
        name: 'codex',
        displayName: 'Codex',
        icon: 'C',
        command: 'codex',
        supportsStructured: true,
      },
    );
    manager.addSession(sessionId, 'Raw Ring Session', adapter, { cwd: '/tmp', hostname: 'test-host' });

    const chunks = [
      `chunk-one:${'a'.repeat(180 * 1024)}`,
      `chunk-two:${'b'.repeat(180 * 1024)}`,
      `chunk-three:${'c'.repeat(180 * 1024)}`,
    ];
    chunks.forEach((chunk, index) => {
      adapter.pushEvent({
        type: 'raw:output',
        sessionId,
        timestamp: Date.now() + index,
        data: { data: Buffer.from(chunk).toString('base64') },
      });
    });

    const session = manager.getSession(sessionId);
    const rawEvents = session?.getRawEventsSince(0) ?? [];
    const firstOffset = (rawEvents[0]?.data as { offsetEnd?: number } | undefined)?.offsetEnd;
    expect(typeof firstOffset).toBe('number');
    const totalBytes = chunks.reduce((sum, chunk) => sum + Buffer.byteLength(chunk), 0);

    const ws = trackSocket(new WebSocket(`${wsUrl}?terminal=1`, [WS_PROTOCOL]));
    let jsonReplays = 0;
    const binaryFrames: Buffer[] = [];
    const framePromise = new Promise<Buffer[]>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Resync timeout')), 3000);
      ws.on('message', (raw: WebSocket.RawData, isBinary: boolean) => {
        if (!isBinary) {
          if ((JSON.parse(raw.toString()) as { type?: string }).type === 'event:batch') jsonReplays += 1;
          return;
        }
        binaryFrames.push(raw as Buffer);
        if (binaryFrames.length < 2) return;
        clearTimeout(timer);
        resolve(binaryFrames);
      });
    });

    await waitForSocketOpen(ws);
    ws.send(JSON.stringify({ type: 'subscribe', sessionId, fromOffset: firstOffset }));
    const [frame, repaint] = await framePromise;

    // [0x02][sidLen][sid][rawStartOffset f64][offsetEnd f64][reset + raw tail]
    expect(frame[0]).toBe(0x02);
    const sidLen = frame[1];
    const rawStart = frame.readDoubleLE(2 + sidLen);
    const offsetEnd = frame.readDoubleLE(2 + sidLen + 8);
    expect(offsetEnd).toBe(totalBytes);
    expect(offsetEnd - rawStart).toBeLessThanOrEqual(256 * 1024);
    const text = frame.subarray(2 + sidLen + 16).toString('utf8');
    expect(text).not.toContain('chunk-one:');
    expect(text).toContain('chunk-three:');
    // The tail is followed by a repaint of the server's screen mirror:
    // [0x03][sidLen][sid][escape sequence], no offsets.
    expect(repaint[0]).toBe(0x03);
    expect(repaint.subarray(2, 2 + repaint[1]).toString('utf8')).toBe(sessionId);
    expect(repaint.subarray(2 + repaint[1]).toString('utf8')).toMatch(/^\x1b\[\?1049l\x1b\[0m\x1b\[1;1H/);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(jsonReplays).toBe(0);
    ws.close();
    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
    });
  });

  it('streams live raw output to terminal sockets as binary frames', async () => {
    const sessionId = `raw-binary-${Date.now()}`;
    const adapter = new RemoteAdapter(
      { sessionId, toolArgs: [], cwd: '/tmp' },
      { name: 'codex', displayName: 'Codex', icon: 'C', command: 'codex', supportsStructured: true },
    );
    manager.addSession(sessionId, 'Raw Binary Session', adapter, { cwd: '/tmp', hostname: 'test-host' });

    const ws = trackSocket(new WebSocket(`${wsUrl}?terminal=1`, [WS_PROTOCOL]));
    const payloadText = `live-binary:${'z'.repeat(5000)}\n`;

    const framePromise = new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Binary frame timeout')), 3000);
      ws.on('message', (raw: WebSocket.RawData, isBinary: boolean) => {
        // Only the live raw:output hot path is binary; ignore any JSON control
        // frames (replay batches, etc.) that may arrive first.
        if (!isBinary) return;
        clearTimeout(timer);
        resolve(raw as Buffer);
      });
    });

    await waitForSocketOpen(ws);
    ws.send(JSON.stringify({ type: 'subscribe', sessionId }));
    // Push live output AFTER subscribing so it flows through the live path
    // (binary), not the subscribe replay (JSON event:batch).
    await new Promise((resolve) => setTimeout(resolve, 50));
    adapter.pushEvent({
      type: 'raw:output',
      sessionId,
      timestamp: Date.now(),
      data: { data: Buffer.from(payloadText).toString('base64') },
    });

    const frame = await framePromise;
    // Header: [type:1][sidLen:1][sid][offsetEnd:f64 LE][raw bytes]
    expect(frame[0]).toBe(0x01);
    const sidLen = frame[1];
    expect(frame.subarray(2, 2 + sidLen).toString('utf8')).toBe(sessionId);
    const offsetEnd = frame.readDoubleLE(2 + sidLen);
    expect(offsetEnd).toBe(Buffer.byteLength(payloadText));
    const rawBytes = frame.subarray(2 + sidLen + 8);
    expect(rawBytes.toString('utf8')).toBe(payloadText);

    ws.close();
    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
    });
  });

  it('does not send dashboard session lists to per-terminal sockets', async () => {
    const ws = trackSocket(new WebSocket(`${wsUrl}?terminal=1`, [WS_PROTOCOL]));
    const messages: Array<{ type?: string }> = [];
    ws.on('message', (raw: WebSocket.RawData) => {
      messages.push(JSON.parse(raw.toString()) as { type?: string });
    });

    await waitForSocketOpen(ws);
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(messages.some((msg) => msg.type === 'session:list')).toBe(false);
    ws.close();
    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
    });
  });

  it('does not send dashboard broadcasts to per-terminal sockets', async () => {
    const ws = trackSocket(new WebSocket(`${wsUrl}?terminal=1`, [WS_PROTOCOL]));
    const messages: Array<{ type?: string }> = [];
    ws.on('message', (raw: WebSocket.RawData) => {
      messages.push(JSON.parse(raw.toString()) as { type?: string });
    });

    await waitForSocketOpen(ws);
    await new Promise((resolve) => setTimeout(resolve, 80));

    const sessionId = `terminal-broadcast-${Date.now()}`;
    const adapter = new RemoteAdapter(
      { sessionId, toolArgs: [], cwd: '/tmp' },
      {
        name: 'codex',
        displayName: 'Codex',
        icon: 'C',
        command: 'codex',
        supportsStructured: true,
      },
    );
    manager.addSession(sessionId, 'Terminal Broadcast Session', adapter, { cwd: '/tmp', hostname: 'test-host' });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(messages.some((msg) => msg.type === 'session:added')).toBe(false);
    ws.close();
    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
    });
  });

  it('accepts dashboard ping heartbeats without invalid-message logs', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const ws = trackSocket(new WebSocket(wsUrl, [WS_PROTOCOL]));
      await waitForSocketOpen(ws);

      ws.send(JSON.stringify({ type: 'subscribe:all' }));
      ws.send(JSON.stringify({ type: 'ping' }));
      await new Promise((resolve) => setTimeout(resolve, 30));

      ws.close();
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
      });
      await new Promise((resolve) => setTimeout(resolve, 20));

      const logs = parseObservabilityLogs(errorSpy.mock.calls as unknown[][]);
      const invalidLogs = logs.filter((log) => log.event === 'ws.invalid_message');
      expect(invalidLogs).toHaveLength(0);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('forwards pasted clipboard images through the terminal websocket', async () => {
    const sessionId = `clipboard-image-${Date.now()}`;
    const adapter = new RemoteAdapter(
      { sessionId, toolArgs: [], cwd: '/tmp' },
      {
        name: 'codex',
        displayName: 'Codex',
        icon: 'C',
        command: 'codex',
        supportsStructured: true,
      },
    );
    let written = '';
    adapter.onWrite = (data) => {
      written += data;
    };
    const session = manager.addSession(sessionId, 'Clipboard Image Session', adapter, { cwd: '/tmp', hostname: 'test-host' });
    session.start();

    const ws = trackSocket(new WebSocket(`${wsUrl}?terminal=1`, [WS_PROTOCOL]));
    const resultPromise = new Promise<{ ok: boolean; mode: string; path?: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Clipboard image result timeout')), 3000);
      ws.on('message', (raw: WebSocket.RawData) => {
        const payload = JSON.parse(raw.toString()) as {
          type?: string;
          sessionId?: string;
          ok?: boolean;
          mode?: string;
          path?: string;
        };
        if (payload.type === 'clipboard:image:result' && payload.sessionId === sessionId) {
          clearTimeout(timer);
          resolve({ ok: !!payload.ok, mode: payload.mode ?? '', path: payload.path });
        }
      });
    });

    await waitForSocketOpen(ws);
    ws.send(JSON.stringify({
      type: 'clipboard:image',
      sessionId,
      mimeType: 'image/png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    }));

    const result = await resultPromise;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(result.ok).toBe(true);
    expect(['remote-clipboard', 'path']).toContain(result.mode);
    expect(written.length).toBeGreaterThan(0);
    if (result.mode === 'remote-clipboard') {
      expect(written).toBe('\x16');
    } else {
      expect(written).toContain(getConfigDir());
      expect(written).toContain('clipboard');
    }
    if (result.path) rmSync(result.path, { force: true });

    ws.close();
    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
    });
  });

  it('pastes a local clipboard image straight from the shared OS clipboard', async () => {
    const sessionId = `clipboard-image-local-${Date.now()}`;
    const adapter = new RemoteAdapter(
      { sessionId, toolArgs: [], cwd: '/tmp' },
      {
        name: 'codex',
        displayName: 'Codex',
        icon: 'C',
        command: 'codex',
        supportsStructured: true,
      },
    );
    let written = '';
    adapter.onWrite = (data) => {
      written += data;
    };
    const session = manager.addSession(sessionId, 'Local Clipboard Session', adapter, { cwd: '/tmp', hostname: 'test-host' });
    // A local session shares the OS clipboard with the browser, so the paste
    // should forward Ctrl+V (\x16) without saving a fallback file or path.
    session.isLocal = true;
    session.start();

    const ws = trackSocket(new WebSocket(`${wsUrl}?terminal=1`, [WS_PROTOCOL]));
    const resultPromise = new Promise<{ ok: boolean; mode: string; path?: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Clipboard image result timeout')), 3000);
      ws.on('message', (raw: WebSocket.RawData) => {
        const payload = JSON.parse(raw.toString()) as {
          type?: string;
          sessionId?: string;
          ok?: boolean;
          mode?: string;
          path?: string;
        };
        if (payload.type === 'clipboard:image:result' && payload.sessionId === sessionId) {
          clearTimeout(timer);
          resolve({ ok: !!payload.ok, mode: payload.mode ?? '', path: payload.path });
        }
      });
    });

    await waitForSocketOpen(ws);
    ws.send(JSON.stringify({
      type: 'clipboard:image',
      sessionId,
      mimeType: 'image/png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    }));

    const result = await resultPromise;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(result.ok).toBe(true);
    expect(result.mode).toBe('remote-clipboard');
    expect(result.path).toBeUndefined();
    expect(written).toBe('\x16');

    ws.close();
    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
    });
  });
});

describe('isLoopbackAddress', () => {
  // Gates the clipboard-image Ctrl+V shortcut: only a browser on the same
  // machine as the PTY shares its OS clipboard. A remote browser (LAN IP) must
  // fall through to upload instead of forwarding \x16.
  it('treats loopback forms as co-located', () => {
    for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '127.0.0.53', 'localhost']) {
      expect(isLoopbackAddress(ip)).toBe(true);
    }
  });

  it('treats LAN/remote and empty addresses as not co-located', () => {
    for (const ip of ['192.168.1.20', '10.0.0.5', '100.81.90.5', '::ffff:192.168.1.20', '2001:db8::1', '', undefined]) {
      expect(isLoopbackAddress(ip)).toBe(false);
    }
  });
});
