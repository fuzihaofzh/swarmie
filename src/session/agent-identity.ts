import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureConfigDir } from '../cli/config.js';

/**
 * Lets a program inside a session call `swarmie ctl` as that session.
 *
 * Each session gets a token derived from its id and a key only this user can
 * read. It opens /api/agent/* and nothing else; it is not a dashboard login.
 */
const ENV_NAMES = ['SWARMIE_URL', 'SWARMIE_SESSION_ID', 'SWARMIE_AGENT_TOKEN', 'SWARMIE_BIN'];
let endpoint: string | null = null;

/** Call before spawning sessions. Without it, sessions get no agent access. */
export function setAgentEndpoint(host: string, port: number): void {
  if (process.env.SWARMIE_AGENT_API === '0') return;
  const reachable = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  endpoint = `http://${reachable.includes(':') ? `[${reachable}]` : reachable}:${port}`;
}

function agentKey(): string {
  const path = join(ensureConfigDir(), 'agent.key');
  try {
    writeFileSync(path, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const key = readFileSync(path, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error(`Invalid agent key in ${path}`);
  return key;
}

export function agentToken(sessionId: string): string {
  return createHmac('sha256', agentKey()).update(`swarmie-agent:${sessionId}`).digest('hex');
}

export function isAgentToken(sessionId: string, token: string): boolean {
  if (process.env.SWARMIE_AGENT_API === '0' || !/^[0-9a-f]{64}$/.test(token)) return false;
  return timingSafeEqual(Buffer.from(agentToken(sessionId), 'hex'), Buffer.from(token, 'hex'));
}

/** Replace any identity inherited from an outer swarmie session with this one. */
export function applyAgentEnv(env: Record<string, string>, sessionId: string): void {
  for (const name of ENV_NAMES) delete env[name];
  if (!endpoint) return;
  env.SWARMIE_URL = endpoint;
  env.SWARMIE_SESSION_ID = sessionId;
  env.SWARMIE_AGENT_TOKEN = agentToken(sessionId);
  // dist/src/session/agent-identity.js -> dist/bin/swarmie.js
  env.SWARMIE_BIN = fileURLToPath(new URL('../../bin/swarmie.js', import.meta.url));
}
