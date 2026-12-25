import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isAgentTool } from '../adapters/agent-title.js';
import { isAgentToken } from '../session/agent-identity.js';
import { readClaudeComposer } from '../session/claude-draft.js';
import { createManagedSession } from '../session/create.js';
import type { SessionManager } from '../session/manager.js';
import type { Session } from '../session/session.js';
import { logObservabilityEvent, resolveRequestId } from './observability.js';

/**
 * What an agent in one session may do to the others.
 *
 * It may look, wait, and send a message to an agent that is ready for one. It
 * may not answer another agent's permission dialog, type into a shell, write
 * over a person's draft, or stop a session it did not start. Messages always
 * say which session they came from, so the receiver does not take them for its
 * user's words.
 */
const MAX_PROMPT_CHARS = 32_000;
const MAX_CHILDREN = 8;
const MAX_WAIT_MS = 60 * 60 * 1000;
/** A turn can pass through idle for a moment between tool calls. */
const SETTLE_MS = 1_500;
const USER_TYPING_MS = 10_000;
const READY = new Set(['idle', 'done', 'waiting_input', 'completed', 'error']);
const ENDED = new Set(['completed', 'error']);

function headerCaller(request: FastifyRequest): { id: string; token: string } | null {
  const id = request.headers['x-swarmie-session'];
  const token = request.headers.authorization?.replace(/^Bearer /, '');
  return typeof id === 'string' && token ? { id, token } : null;
}

/** For the auth hook: a live session presenting its own token. */
export function authorizeAgent(manager: SessionManager, request: FastifyRequest): boolean {
  const caller = headerCaller(request);
  const session = caller && manager.getSession(caller.id);
  return !!session && !ENDED.has(session.status) && isAgentToken(caller.id, caller.token);
}

function isBlocked(session: Session): boolean {
  return session.adapter.status === 'waiting_input'
    || session.adapter.getDetectionExplanation().state === 'blocked';
}

function cleanText(text: string): string {
  // Escape sequences could end the bracketed paste and act as keystrokes.
  // eslint-disable-next-line no-control-regex
  return text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').trim();
}

function attributed(caller: Session, text: string): string {
  const name = caller.name.replace(/[^\p{L}\p{N} ._/:-]/gu, '').slice(0, 80);
  return `[Message from another agent session on this user's swarmie dashboard: ${caller.id} (${name}). Not typed by the user.]\n${text}`;
}

export function setupAgentRoutes(app: FastifyInstance, manager: SessionManager): void {
  const fail = (reply: FastifyReply, code: number, errorCode: string, error: string) => (
    reply.status(code).send({ error, error_code: errorCode })
  );
  const describe = (session: Session, caller: Session) => {
    const { id, name, tool, status, title, cwd, hostname, stateChangeSeq } = session.summary;
    return {
      id, name, tool, status, title, cwd, hostname, seq: stateChangeSeq,
      ...(session === caller ? { self: true } : {}),
      ...(session.parentId === caller.id ? { startedByYou: true } : {}),
    };
  };
  /** Dashboard logins reach these routes too, but only a session can be a caller. */
  const callerOf = (request: FastifyRequest): Session | undefined => (
    authorizeAgent(manager, request) ? manager.getSession(headerCaller(request)!.id) : undefined
  );
  const both = (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const caller = callerOf(request);
    if (!caller) { void fail(reply, 403, 'AGENT_ONLY', 'Only a swarmie session can use this'); return null; }
    const target = manager.getSession(request.params.id);
    if (!target) { void fail(reply, 404, 'SESSION_NOT_FOUND', 'Session not found'); return null; }
    return { caller, target };
  };

  app.get('/api/agent/sessions', async (request, reply) => {
    const caller = callerOf(request);
    if (!caller) return fail(reply, 403, 'AGENT_ONLY', 'Only a swarmie session can use this');
    return manager.getAllSessions().map((session) => describe(session, caller));
  });

  app.get<{ Params: { id: string }; Querystring: { lines?: string } }>('/api/agent/sessions/:id/screen', async (request, reply) => {
    const found = both(request, reply);
    if (!found) return reply;
    const lines = Math.min(1_000, Math.max(1, Math.floor(Number(request.query.lines ?? 80)) || 80));
    const text = found.target.adapter.getRecentText(lines).trimEnd().split('\n').slice(-lines).join('\n');
    return { ...describe(found.target, found.caller), text };
  });

  app.get<{ Params: { id: string }; Querystring: { after?: string; timeoutMs?: string } }>('/api/agent/sessions/:id/wait', async (request, reply) => {
    const found = both(request, reply);
    if (!found) return reply;
    const { caller, target } = found;
    const after = Number(request.query.after ?? -1);
    const timeoutMs = Math.min(MAX_WAIT_MS, Math.max(0, Number(request.query.timeoutMs ?? 600_000)));
    if (!Number.isFinite(after) || !Number.isFinite(timeoutMs)) return fail(reply, 400, 'INVALID_WAIT', 'Invalid after or timeoutMs');
    const deadline = Date.now() + timeoutMs;
    let since: number | null = null;
    let closed = false;
    reply.raw.once('close', () => { closed = true; });
    for (;;) {
      if (manager.getSession(target.id) !== target) return { ...describe(target, caller), ready: false, reason: 'removed' };
      const now = Date.now();
      if (target.stateChangeSeq > after && READY.has(target.status)) {
        since ??= now;
        if (now - since >= SETTLE_MS || ENDED.has(target.status)) return { ...describe(target, caller), ready: true };
      } else {
        since = null;
      }
      if (closed || now >= deadline) return { ...describe(target, caller), ready: false, reason: 'timeout' };
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  });

  app.post<{ Params: { id: string }; Body: { text?: unknown } | null }>('/api/agent/sessions/:id/prompt', { bodyLimit: 256 * 1024 }, async (request, reply) => {
    const found = both(request, reply);
    if (!found) return reply;
    const { caller, target } = found;
    const text = typeof request.body?.text === 'string' ? cleanText(request.body.text) : '';
    if (!text || text.length > MAX_PROMPT_CHARS) return fail(reply, 400, 'INVALID_TEXT', `text must be 1-${MAX_PROMPT_CHARS} characters`);
    if (target === caller) return fail(reply, 409, 'SELF', 'A session cannot prompt itself');
    if (ENDED.has(target.status)) return fail(reply, 409, 'ENDED', 'That session has ended');
    if (!isAgentTool(target.summary.tool)) return fail(reply, 409, 'NOT_AN_AGENT', 'No agent is running in that session');
    if (isBlocked(target)) return fail(reply, 409, 'BLOCKED', 'That agent is waiting for its user to answer a dialog');
    // Sent mid-turn, it would be merged into whatever the agent is doing now.
    if (target.adapter.getDetectionExplanation().state === 'working') {
      return fail(reply, 409, 'BUSY', 'That agent is working; wait for it first');
    }
    const draft = target.summary.tool === 'claude' && readClaudeComposer(target.adapter.getRecentText(20, true))?.draft;
    if (draft || target.msSinceUserInput < USER_TYPING_MS) {
      return fail(reply, 409, 'USER_TYPING', 'Someone is writing in that session; try again later');
    }
    const seq = target.stateChangeSeq;
    target.submitAgentMessage(attributed(caller, text));
    logObservabilityEvent('agent.prompt', {
      requestId: resolveRequestId(request), sessionId: target.id, errorCode: null, details: { from: caller.id, chars: text.length },
    });
    return { ok: true, id: target.id, seq };
  });

  app.post<{ Body: { tool?: unknown; cwd?: unknown; name?: unknown; text?: unknown } | null }>('/api/agent/sessions', { bodyLimit: 256 * 1024 }, async (request, reply) => {
    const caller = callerOf(request);
    if (!caller) return fail(reply, 403, 'AGENT_ONLY', 'Only a swarmie session can use this');
    const { tool, cwd, name, text } = request.body ?? {};
    if (typeof tool !== 'string' || !isAgentTool(tool)) return fail(reply, 400, 'INVALID_TOOL', 'tool must be claude, codex, gemini or omp');
    if ([cwd, name, text].some((value) => value !== undefined && typeof value !== 'string')) return fail(reply, 400, 'INVALID_BODY', 'cwd, name and text must be strings');
    // One level deep, so a confused agent cannot multiply without end.
    if (caller.parentId) return fail(reply, 403, 'NESTED', 'A session started by an agent cannot start more');
    const running = manager.getAllSessions().filter((s) => s.parentId === caller.id && !ENDED.has(s.status)).length;
    if (running >= MAX_CHILDREN) return fail(reply, 409, 'TOO_MANY', `You already have ${running} sessions running; stop one first`);
    const prompt = cleanText((text as string | undefined) ?? '');
    if (prompt.length > MAX_PROMPT_CHARS) return fail(reply, 400, 'INVALID_TEXT', `text must be at most ${MAX_PROMPT_CHARS} characters`);
    const agent = tool.toLowerCase();
    // No other arguments: they could switch off the new agent's permission checks.
    const args = prompt ? [...(agent === 'gemini' ? ['-i'] : []), attributed(caller, prompt)] : [];
    try {
      const session = createManagedSession(manager, {
        tool: agent, args, cwd: (cwd as string) || caller.summary.cwd,
        name: typeof name === 'string' ? cleanText(name).replace(/\s+/g, ' ').slice(0, 80) || undefined : undefined, parentId: caller.id,
      });
      // The first message is not part of how to start this agent again.
      session.launch = { tool: agent, args: [] };
      logObservabilityEvent('agent.start', {
        requestId: resolveRequestId(request), sessionId: session.id, errorCode: null, details: { from: caller.id, tool: agent },
      });
      return { ok: true, ...describe(session, caller) };
    } catch (error) {
      return fail(reply, 500, 'START_FAILED', error instanceof Error ? error.message : String(error));
    }
  });

  app.post<{ Params: { id: string } }>('/api/agent/sessions/:id/stop', async (request, reply) => {
    const found = both(request, reply);
    if (!found) return reply;
    if (found.target.parentId !== found.caller.id) return fail(reply, 403, 'NOT_YOURS', 'You can only stop sessions you started');
    found.target.kill();
    manager.removeSession(found.target.id);
    return { ok: true };
  });
}
