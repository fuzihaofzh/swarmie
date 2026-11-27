import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupAuth } from '../src/server/auth.js';
import { hashPassword } from '../src/server/password.js';
import { setupWebSocket } from '../src/server/websocket.js';
import { setupRoutes } from '../src/server/routes.js';
import { SessionManager } from '../src/session/manager.js';
import { RemoteAdapter } from '../src/adapters/remote.js';
import { getConfigDir, loadConfig, saveConfig, replacePasswordHash } from '../src/cli/config.js';

const PASSWORD = 'correct-horse-audit-password';
const NEXT_PASSWORD = 'replacement-audit-password';
const LEGACY_HASH = createHash('sha256').update(PASSWORD).digest('hex');
const configFile = join(getConfigDir(), 'config.json');
const apps: FastifyInstance[] = [];

async function makeApp(options: { stored?: boolean; insecure?: boolean; proxy?: boolean } = {}) {
  const app = Fastify({ trustProxy: options.proxy ? 'loopback' : false });
  apps.push(app);
  await app.register(cors, { origin: true, credentials: false, allowedHeaders: ['Content-Type', 'Authorization'] });
  const auth = await setupAuth(app, options.stored ? undefined : PASSWORD, { allowInsecureHttp: options.insecure });
  return { app, auth };
}

function login(app: FastifyInstance, password: unknown = PASSWORD, headers: Record<string, string> = {}) {
  return app.inject({ method: 'POST', url: '/api/auth', headers, payload: { password } });
}

async function authenticatedApp() {
  const result = await makeApp();
  result.app.get('/api/probe', async () => ({ private: true }));
  const response = await login(result.app);
  expect(response.statusCode).toBe(200);
  return { ...result, token: response.json().token as string, cookie: response.headers['set-cookie']!.toString().split(';')[0] };
}

async function terminalApp(stored = false) {
  // injectWS uses in-memory streams with no peer address; transport is tested separately.
  const { app, auth } = await makeApp({ insecure: true, stored });
  await app.register(websocket);
  const manager = new SessionManager();
  const adapter = new RemoteAdapter({ sessionId: 'audit', toolArgs: [] }, {
    name: 'test', displayName: 'test', command: 'test', icon: '', supportsStructured: false,
  });
  const session = manager.addSession('audit', 'audit', adapter);
  const write = vi.spyOn(session, 'write').mockImplementation(() => {});
  setupRoutes(app, manager);
  const handle = setupWebSocket(app, manager, auth);
  app.addHook('onClose', async () => { handle.stop(); session.kill(); });
  const response = await login(app);
  const token = response.json().token as string;
  const ws = await app.injectWS('/ws', { headers: { authorization: `Bearer ${token}` } });
  return { app, auth, token, ws, write, session, manager };
}

beforeEach(() => {
  if (existsSync(configFile)) unlinkSync(configFile);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) {
    // Fastify's WS preClose waits for sockets; close them before closing the app.
    if (app.websocketServer) for (const ws of app.websocketServer.clients) ws.terminate();
    await app.close();
  }
});

describe('authentication security', () => {
  it('checks shared credentials immediately on requests and WS input, before the poll runs', async () => {
    saveConfig({ ...loadConfig(), passwordHash: await hashPassword(PASSWORD) });
    const { app, token, write } = await terminalApp(true);
    const socket = [...app.websocketServer.clients][0];
    saveConfig({ ...loadConfig(), passwordHash: await hashPassword(NEXT_PASSWORD) });
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'input', sessionId: 'audit', data: 'stale' })));
    expect(write).not.toHaveBeenCalled();
    expect((await app.inject({ url: '/api/health', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(401);
    expect((await login(app)).statusCode).toBe(401);
    expect((await login(app, NEXT_PASSWORD)).statusCode).toBe(200);
  });

  it('fails closed if credentials disappear or become corrupt while running', async () => {
    saveConfig({ ...loadConfig(), passwordHash: await hashPassword(PASSWORD) });
    const { app, token } = await terminalApp(true);
    const config = loadConfig();
    for (const corrupt of [undefined, '{broken', JSON.stringify({ passwordHash: '' })]) {
      if (corrupt === undefined) unlinkSync(configFile);
      else writeFileSync(configFile, corrupt);
      expect((await login(app)).statusCode).toBe(503);
      expect((await app.inject('/setup')).statusCode).toBe(503);
    }
    saveConfig(config);
    expect((await app.inject({ url: '/api/health', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(401);
    expect((await login(app)).statusCode).toBe(200);
  });

  it('allows only one initial setup across instances sharing a configuration', async () => {
    const first = await makeApp({ stored: true });
    const firstKey = /Initial setup key: ([a-f0-9]+)/.exec(vi.mocked(console.error).mock.calls.flat().join(' '))![1];
    vi.mocked(console.error).mockClear();
    const second = await makeApp({ stored: true });
    const secondKey = /Initial setup key: ([a-f0-9]+)/.exec(vi.mocked(console.error).mock.calls.flat().join(' '))![1];
    const results = await Promise.all([
      first.app.inject({ method: 'POST', url: '/api/auth/setup', payload: { setupKey: firstKey, password: PASSWORD } }),
      second.app.inject({ method: 'POST', url: '/api/auth/setup', payload: { setupKey: secondKey, password: NEXT_PASSWORD } }),
    ]);
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(results.filter((r) => r.statusCode === 409)).toHaveLength(1);
    const winner = results[0].statusCode === 200 ? PASSWORD : NEXT_PASSWORD;
    expect((await login(first.app, winner)).statusCode).toBe(200);
    expect((await login(second.app, winner)).statusCode).toBe(200);
  });

  it('does not overwrite a newer password or bypass another process holding the update lock', () => {
    saveConfig({ ...loadConfig(), passwordHash: LEGACY_HASH });
    const lock = join(getConfigDir(), 'password-update.lock');
    writeFileSync(lock, 'another process', { flag: 'wx', mode: 0o600 });
    expect(replacePasswordHash(LEGACY_HASH, 'newer')).toBe(false);
    expect(loadConfig().passwordHash).toBe(LEGACY_HASH);
    unlinkSync(lock);
    expect(replacePasswordHash('outdated', 'newer')).toBe(false);
    expect(existsSync(lock)).toBe(false);
    expect(replacePasswordHash(LEGACY_HASH, LEGACY_HASH)).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  it('propagates shared password changes to other instances, including idle sockets', async () => {
    saveConfig({ ...loadConfig(), passwordHash: await hashPassword(PASSWORD) });
    const first = await terminalApp(true);
    const second = await terminalApp(true);
    const closed = new Promise<number>((resolve) => second.ws.once('close', resolve));
    const changed = await first.app.inject({ method: 'POST', url: '/api/auth/change-password',
      headers: { authorization: `Bearer ${first.token}` }, payload: { current: PASSWORD, password: NEXT_PASSWORD } });
    expect(changed.statusCode).toBe(200);
    // No requests to the second server: an idle connection must also be revoked.
    expect(await Promise.race([closed, new Promise((resolve) => setTimeout(() => resolve('timeout'), 2000))])).toBe(4001);
    expect((await second.app.inject({ url: '/api/health', headers: { authorization: `Bearer ${second.token}` } })).statusCode).toBe(401);
    expect((await login(second.app)).statusCode).toBe(401);
    expect((await login(second.app, NEXT_PASSWORD)).statusCode).toBe(200);
  });

  it('rejects malformed WS fields without throwing or changing session settings', async () => {
    const { app, write, session } = await terminalApp();
    const socket = [...app.websocketServer.clients][0];
    for (const msg of [
      { type: 'subscribe', sessionId: 'audit', fromOffset: { toString: {} } },
      { type: 'history:load', sessionId: 'audit', fromOffset: 0, toOffset: {} },
      { type: 'input', sessionId: 'audit', data: {} },
      { type: 'set:autoApprove', sessionId: 'audit', value: 'false' },
      { type: 'event', event: { type: 'status:change', sessionId: 'audit', timestamp: Date.now(), data: null } },
      { type: 'register', sessionId: 'bad', name: {}, adapterInfo: {} },
    ]) expect(() => socket.emit('message', Buffer.from(JSON.stringify(msg)))).not.toThrow();
    expect(write).not.toHaveBeenCalled();
    expect(session.autoApprove).toBe(false);
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'input', sessionId: 'audit', data: 'ok' })));
    expect(write).toHaveBeenCalledWith('ok');
  });

  it('contains unexpected adapter exceptions to the affected socket', async () => {
    const { app, write } = await terminalApp();
    write.mockImplementation(() => { throw new Error('adapter failed'); });
    const socket = [...app.websocketServer.clients][0];
    const close = vi.spyOn(socket, 'close');
    expect(() => socket.emit('message', Buffer.from(JSON.stringify({ type: 'input', sessionId: 'audit', data: 'ok' })))).not.toThrow();
    expect(close).toHaveBeenCalledWith(1011, 'Message processing failed');
  });

  it('issues independent expiring tokens; password hashes and URL tokens cannot authenticate', async () => {
    const { app, token, cookie } = await authenticatedApp();
    const second = await login(app);
    expect(second.json().token).not.toBe(token);
    expect(token).not.toBe(LEGACY_HASH);
    expect(second.json().expiresAt).toBeGreaterThan(Date.now());
    expect((await app.inject({ url: '/api/probe', headers: { cookie } })).statusCode).toBe(200);
    for (const headers of [{ cookie: `swarmie-auth=${LEGACY_HASH}` }, { authorization: `Bearer ${LEGACY_HASH}` }]) {
      expect((await app.inject({ url: '/api/probe', headers })).statusCode).toBe(401);
    }
    expect((await app.inject(`/api/probe?token=${token}`)).statusCode).toBe(401);
    const other = await makeApp();
    other.app.get('/api/probe', async () => ({}));
    expect((await other.app.inject({ url: '/api/probe', headers: { cookie } })).statusCode).toBe(401);
    expect(second.headers['cache-control']).toBe('no-store');
    expect(second.headers['set-cookie']).toContain('HttpOnly');
    expect(second.headers['set-cookie']).toContain('SameSite=Strict');
  });

  it('migrates legacy passwords only after verification and restricts existing file permissions', async () => {
    saveConfig({ ...loadConfig(), passwordHash: LEGACY_HASH });
    chmodSync(getConfigDir(), 0o755);
    chmodSync(configFile, 0o644);
    const { app } = await makeApp({ stored: true });
    expect((await login(app, 'incorrect')).statusCode).toBe(401);
    expect(loadConfig().passwordHash).toBe(LEGACY_HASH);
    expect((await login(app)).statusCode).toBe(200);
    const stored = loadConfig().passwordHash!;
    expect(stored).toMatch(/^scrypt-v1\$/);
    expect(stored).not.toContain(PASSWORD);
    expect((await login(app)).statusCode).toBe(200);
    if (process.platform !== 'win32') {
      expect(statSync(getConfigDir()).mode & 0o777).toBe(0o700);
      expect(statSync(configFile).mode & 0o777).toBe(0o600);
    }
    expect(readFileSync(configFile, 'utf8')).not.toContain(LEGACY_HASH);
  });

  it('fails closed on corrupt configuration or an invalid stored password hash', async () => {
    writeFileSync(configFile, '{broken');
    await expect(makeApp({ stored: true })).rejects.toThrow();
    writeFileSync(configFile, JSON.stringify({ passwordHash: '' }));
    await expect(makeApp({ stored: true })).rejects.toThrow('Invalid stored password hash');
  });

  it('requires the one-time setup key and a strong password, and prevents concurrent setup', async () => {
    const { app } = await makeApp({ stored: true, insecure: true });
    const log = vi.mocked(console.error).mock.calls.flat().join(' ');
    const setupKey = /Initial setup key: ([a-f0-9]+)/.exec(log)![1];
    const setup = (payload: Record<string, unknown>, headers: Record<string, string> = {}) => app.inject({
      method: 'POST', url: '/api/auth/setup', remoteAddress: '192.0.2.10', headers, payload,
    });
    expect((await setup({ password: PASSWORD })).statusCode).toBe(403);
    expect((await setup({ password: PASSWORD, setupKey }, { origin: 'http://evil.test' })).statusCode).toBe(403);
    expect((await setup({ password: 'abcd', setupKey })).statusCode).toBe(400);
    const results = await Promise.all([setup({ password: PASSWORD, setupKey }), setup({ password: NEXT_PASSWORD, setupKey })]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 403]);
    expect((await setup({ password: PASSWORD, setupKey })).statusCode).toBe(403);
    expect(loadConfig().passwordHash).toMatch(/^scrypt-v1\$/);
    expect((await app.inject('/setup')).body).not.toContain(setupKey);
  });

  it('limits attempts across login requests and ignores forged forwarded IPs', async () => {
    const { app } = await makeApp();
    // Invalid types fail safely and count toward the same budget as guesses.
    for (let i = 0; i < 10; i++) {
      const res = await login(app, i % 2 ? { bad: true } : '', { 'x-forwarded-for': `192.0.2.${i}` });
      expect(res.statusCode).toBe(401);
    }
    const throttled = await login(app);
    expect(throttled.statusCode).toBe(429);
    expect(Number(throttled.headers['retry-after'])).toBeGreaterThan(0);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 16 * 60 * 1000);
    expect((await login(app)).statusCode).toBe(200);
  });

  it('blocks cookie authentication from other origins but permits explicit remote bearer tokens', async () => {
    const { app, cookie, token } = await authenticatedApp();
    for (const origin of ['http://localhost:9999', 'http://evil.test', 'null']) {
      const denied = await app.inject({ url: '/api/probe', headers: { cookie, origin } });
      expect(denied.statusCode).toBe(401);
      expect(denied.headers['access-control-allow-credentials']).toBeUndefined();
      expect((await app.inject({ url: '/api/probe', headers: { authorization: `Bearer ${token}`, origin } })).statusCode).toBe(200);
    }
    expect((await app.inject({ url: '/api/probe', headers: { cookie, origin: 'http://localhost', host: 'localhost' } })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/probe', headers: { cookie, 'sec-fetch-site': 'cross-site' } })).statusCode).toBe(401);
    const remoteLogin = await login(app, PASSWORD, { origin: 'http://remote-dashboard.test' });
    expect(remoteLogin.statusCode).toBe(200);
    expect(remoteLogin.headers['set-cookie']).toBeUndefined();
    expect(remoteLogin.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('protects change-password/logout and paths merely beginning with /api/auth', async () => {
    const { app } = await makeApp();
    app.get('/api/auth-private', async () => ({ secret: true }));
    for (const path of ['/api/auth/change-password', '/api/auth/logout']) {
      expect((await app.inject({ method: 'POST', url: path, payload: { current: PASSWORD, password: NEXT_PASSWORD } })).statusCode).toBe(401);
    }
    expect((await app.inject('/api/auth-private')).statusCode).toBe(401);
  });

  it('rejects weak or oversized new passwords without changing the working credential', async () => {
    const { app, token } = await authenticatedApp();
    for (const password of ['short', 'a'.repeat(1025), { invalid: true }]) {
      const response = await app.inject({ method: 'POST', url: '/api/auth/change-password', headers: { authorization: `Bearer ${token}` }, payload: { current: PASSWORD, password } });
      expect(response.statusCode).toBe(400);
    }
    expect((await login(app)).statusCode).toBe(200);
    const another = Fastify();
    apps.push(another);
    await expect(setupAuth(another, 'weak')).rejects.toThrow('at least 12');
  });

  it('blocks unauthenticated malformed URLs before a private fallback handler can run', async () => {
    const { app } = await makeApp();
    app.setNotFoundHandler(async () => ({ secret: 'private-fallback-content' }));
    for (const method of ['GET', 'POST', 'TRACE'] as const) {
      for (const url of ['/%zz', '/api/%E0%A4%A', '/api/' + 'a'.repeat(1000)]) {
        const response = await app.inject({ method, url });
        expect(response.body).not.toContain('private-fallback-content');
        expect(response.statusCode).toBeGreaterThanOrEqual(300);
      }
    }
  });

  it('rejects foreign-origin cookie websocket upgrades and accepts explicit remote protocol tokens', async () => {
    const { app, auth } = await makeApp({ insecure: true });
    await app.register(websocket);
    app.get('/ws', { websocket: true }, (ws, request) => { auth.bindSocket(request, ws); });
    const token = (await login(app)).json().token;
    await expect(app.injectWS('/ws', { headers: { cookie: `swarmie-auth=${token}`, origin: 'http://localhost:9999', host: 'localhost:3200' } })).rejects.toThrow('401');
    const ws = await app.injectWS('/ws', { headers: { origin: 'http://dashboard.test', 'sec-websocket-protocol': `swarmie-token.${token}` } });
    expect(ws.readyState).toBe(1);
    ws.terminate();
  });

  it('revokes HTTP credentials and terminal input immediately on password change', async () => {
    const { app, token, ws, write } = await terminalApp();
    ws.send(JSON.stringify({ type: 'input', sessionId: 'audit', data: 'before' }));
    await vi.waitFor(() => expect(write).toHaveBeenCalledWith('before'));
    const close = new Promise<number>((resolve) => ws.once('close', resolve));
    const changed = await app.inject({ method: 'POST', url: '/api/auth/change-password', headers: { authorization: `Bearer ${token}` }, payload: { current: PASSWORD, password: NEXT_PASSWORD } });
    expect(changed.statusCode).toBe(200);
    expect(await close).toBe(4001);
    expect((await app.inject({ url: '/api/sessions', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(401);
    expect((await login(app)).statusCode).toBe(401);
    expect((await login(app, NEXT_PASSWORD)).statusCode).toBe(200);
    expect(write).toHaveBeenCalledTimes(1);
    expect((await app.inject({ url: '/api/sessions', headers: { authorization: `Bearer ${changed.json().token}` } })).statusCode).toBe(200);
  });

  it('logout revokes only that login, including its websocket', async () => {
    const { app, token, ws } = await terminalApp();
    const other = (await login(app)).json().token;
    const close = new Promise<number>((resolve) => ws.once('close', resolve));
    expect((await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(200);
    expect(await close).toBe(4001);
    expect((await app.inject({ url: '/api/sessions', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(401);
    expect((await app.inject({ url: '/api/sessions', headers: { authorization: `Bearer ${other}` } })).statusCode).toBe(200);
  });

  it('checks absolute token expiry before processing websocket input', async () => {
    const { app, token, ws, write } = await terminalApp();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 25 * 60 * 60 * 1000);
    const close = new Promise<number>((resolve) => ws.once('close', resolve));
    ws.send(JSON.stringify({ type: 'input', sessionId: 'audit', data: 'must-not-run' }));
    expect(await close).toBe(4001);
    expect(write).not.toHaveBeenCalled();
    expect((await app.inject({ url: '/api/sessions', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(401);
  });

  it('rejects unprotected remote HTTP and forged HTTPS headers', async () => {
    const { app } = await makeApp();
    const res = await app.inject({ method: 'POST', url: '/api/auth', remoteAddress: '192.0.2.10', headers: { 'x-forwarded-proto': 'https', 'x-forwarded-for': '127.0.0.1' }, payload: { password: PASSWORD } });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toContain('HTTPS');
  });

  it('supports explicit VPN HTTP and HTTPS through a trusted local proxy with Secure cookies', async () => {
    const insecure = await makeApp({ insecure: true });
    expect((await insecure.app.inject({ method: 'POST', url: '/api/auth', remoteAddress: '192.0.2.10', payload: { password: PASSWORD } })).statusCode).toBe(200);
    const proxy = await makeApp({ proxy: true });
    const headers = { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'swarmie.example', 'x-forwarded-for': '192.0.2.10', origin: 'https://swarmie.example' };
    const res = await proxy.app.inject({ method: 'POST', url: '/api/auth', remoteAddress: '127.0.0.1', headers, payload: { password: PASSWORD } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['set-cookie']).toContain('Secure');
    expect((await proxy.app.inject({ method: 'POST', url: '/api/auth', remoteAddress: '192.0.2.10', headers, payload: { password: PASSWORD } })).statusCode).toBe(403);
  });
});
