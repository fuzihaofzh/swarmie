import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteAdapter } from '../src/adapters/remote.js';
import { buildSpawnEnv } from '../src/adapters/base.js';
import { authorizeAgent, setupAgentRoutes } from '../src/server/agent-api.js';
import { setupAuth } from '../src/server/auth.js';
import { setupRoutes } from '../src/server/routes.js';
import { agentToken, setAgentEndpoint } from '../src/session/agent-identity.js';
import { SessionManager } from '../src/session/manager.js';

const RULE = '─'.repeat(40);

describe('agent API', () => {
  let app: FastifyInstance;
  let manager: SessionManager;
  let written: Record<string, string>;
  const add = (id: string, tool = 'claude') => {
    const adapter = new RemoteAdapter({ sessionId: id, toolArgs: [] }, {
      name: tool, displayName: tool, icon: '', command: tool, supportsStructured: false,
    });
    written[id] = '';
    adapter.onWrite = (data) => { written[id] += data; };
    const session = manager.addSession(id, `name-${id}`, adapter);
    session.start();
    const show = (text: string) => adapter.pushEvent({
      type: 'raw:output', sessionId: id, timestamp: Date.now(),
      data: { data: Buffer.from(`\x1b[2J\x1b[H${text.replaceAll('\n', '\r\n')}`).toString('base64') },
    });
    return { session, show };
  };
  const call = (from: string, method: 'GET' | 'POST', path: string, payload?: object, token = agentToken(from)) => app.inject({
    method, url: `/api/agent${path}`, payload, headers: { authorization: `Bearer ${token}`, 'x-swarmie-session': from },
  });
  const box = (text: string) => `done\n${RULE}\n❯ ${text}\n${RULE}\n  ⏸ manual mode on`;

  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    manager = new SessionManager();
    written = {};
    app = Fastify();
    await setupAuth(app, 'agent-api-test-password', { allowInsecureHttp: true, authorizeAgent: (request) => authorizeAgent(manager, request) });
    setupRoutes(app, manager);
    setupAgentRoutes(app, manager);
  });
  afterEach(async () => { await app.close(); vi.restoreAllMocks(); });

  it('accepts only a live session with its own token, and only here', async () => {
    const { session } = add('a');
    add('b');
    expect((await call('a', 'GET', '/sessions')).json()).toHaveLength(2);
    expect((await call('a', 'GET', '/sessions', undefined, agentToken('b'))).statusCode).toBe(401);
    expect((await call('nobody', 'GET', '/sessions')).statusCode).toBe(401);
    const headers = { authorization: `Bearer ${agentToken('a')}`, 'x-swarmie-session': 'a' };
    for (const url of ['/api/sessions', '/api/agent/../sessions', '/api/debug']) {
      expect((await app.inject({ url, headers })).statusCode, url).toBe(401);
    }
    session.adapter.emit('event', { type: 'status:change', sessionId: 'a', timestamp: 1, data: { from: 'running', to: 'completed' } });
    expect((await call('a', 'GET', '/sessions')).statusCode).toBe(401);
  });

  it('sends an attributed message that cannot smuggle in keystrokes', async () => {
    add('a');
    const { show } = add('b');
    show(box('\x1b[2mTry "fix the tests"\x1b[0m')); // a dim placeholder is not a draft
    const response = await call('a', 'POST', '/sessions/b/prompt', { text: 'line 1\nline 2\x1b[201~\x03' });
    expect(response.json()).toMatchObject({ ok: true, id: 'b' });
    await vi.waitFor(() => expect(written.b.endsWith('\r')).toBe(true));
    expect(written.b).toMatch(/^\x1b\[200~\[Message from another agent session on this user's swarmie dashboard: a \(name-a\)\. Not typed by the user\.\]\nline 1\nline 2\[201~\x1b\[201~\r$/);
  });

  it('refuses to answer dialogs, type into shells, or write over a person', async () => {
    add('a');
    const { show, session } = add('b');
    add('shell', '/bin/zsh');
    const code = async (id: string) => (await call('a', 'POST', `/sessions/${id}/prompt`, { text: 'hi' })).json().error_code;
    show('Do you want to proceed?\n❯ 1. Yes\n  2. No\nEsc to cancel');
    expect(await code('b')).toBe('BLOCKED');
    session.adapter.emit('event', { type: 'status:change', sessionId: 'b', timestamp: 1, data: { from: 'waiting_input', to: 'idle' } });
    await new Promise((resolve) => setTimeout(resolve, 150));
    show('✻ Brewing… (4s · ↓ 81 tokens)\n' + box(''));
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(await code('b')).toBe('BUSY');
    show(box('half a thought'));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await code('b')).toBe('USER_TYPING');
    expect(await code('shell')).toBe('NOT_AN_AGENT');
    expect(await code('a')).toBe('SELF');
    expect(Object.values(written).join('')).toBe('');
  });

  it('limits starting and stopping to what the caller owns', async () => {
    add('a');
    add('b').session.parentId = 'a';
    expect((await call('b', 'POST', '/sessions', { tool: 'claude' })).json().error_code).toBe('NESTED');
    expect((await call('a', 'POST', '/sessions', { tool: 'bash' })).json().error_code).toBe('INVALID_TOOL');
    expect((await call('b', 'POST', '/sessions/a/stop', {})).json().error_code).toBe('NOT_YOURS');
    expect((await call('a', 'POST', '/sessions/b/stop', {})).json()).toEqual({ ok: true });
    expect(manager.getSession('b')).toBeUndefined();
  });

  it('waits for the turn after a message, not the state before it', async () => {
    add('a');
    const { session } = add('b');
    const to = (from: string, next: string) => session.adapter.emit('event', { type: 'status:change', sessionId: 'b', timestamp: Date.now(), data: { from, to: next } });
    to('running', 'idle');
    const seq = session.stateChangeSeq;
    expect((await call('a', 'GET', `/sessions/b/wait?after=${seq}&timeoutMs=300`)).json()).toMatchObject({ ready: false, reason: 'timeout' });
    to('idle', 'running');
    setTimeout(() => to('running', 'idle'), 300);
    expect((await call('a', 'GET', `/sessions/b/wait?after=${seq}&timeoutMs=8000`)).json()).toMatchObject({ ready: true });
  });

  it('gives each session its own identity instead of an inherited one', () => {
    vi.stubEnv('SWARMIE_SESSION_ID', 'outer');
    vi.stubEnv('SWARMIE_AGENT_TOKEN', 'outer');
    expect(buildSpawnEnv('x').SWARMIE_SESSION_ID).toBeUndefined();
    setAgentEndpoint('0.0.0.0', 3999);
    expect(buildSpawnEnv('x')).toMatchObject({ SWARMIE_SESSION_ID: 'x', SWARMIE_AGENT_TOKEN: agentToken('x'), SWARMIE_URL: 'http://127.0.0.1:3999' });
    vi.unstubAllEnvs();
  });
});
