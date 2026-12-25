import { statSync } from 'node:fs';
import { nanoid } from 'nanoid';
import { createAdapter } from '../adapters/registry.js';
import { isPowerShell, shellBasename } from '../cli/shell.js';
import type { SessionManager } from './manager.js';
import type { Session } from './session.js';

export interface ManagedSessionOptions {
  id?: string;
  name?: string;
  tool: string;
  args?: string[];
  cwd: string;
  cols?: number;
  rows?: number;
  parentId?: string;
  /** Applied before the process starts. */
  prepare?: (session: Session) => void;
}

/** Spawn a session owned by this server. Throws without leaving a phantom entry behind. */
export function createManagedSession(manager: SessionManager, options: ManagedSessionOptions): Session {
  const { tool, cwd } = options;
  const id = options.id ?? nanoid(12);
  const name = options.name || `${isPowerShell(tool) ? shellBasename(tool) : tool}-${id.slice(0, 6)}`;
  try {
    if (!statSync(cwd).isDirectory()) throw new Error(`Working directory is not a directory: ${cwd}`);
    const launch = { tool, args: options.args ?? [] };
    const adapter = createAdapter(tool, {
      sessionId: id, toolArgs: launch.args, cols: options.cols ?? 120, rows: options.rows ?? 30, cwd,
    });
    const session = manager.addSession(id, name, adapter, { cwd });
    session.isLocal = false;
    session.launch = launch;
    session.parentId = options.parentId;
    options.prepare?.(session);
    session.start();
    return session;
  } catch (error) {
    const failed = manager.getSession(id);
    if (failed) {
      try { failed.kill(); } catch { /* ignore */ }
      manager.removeSession(id);
    }
    throw error;
  }
}
