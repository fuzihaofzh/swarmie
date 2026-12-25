import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { nanoid } from 'nanoid';
import { getConfigDir, getLockPath } from '../cli/config.js';
import { isAgentTool } from '../adapters/agent-title.js';
import { createManagedSession } from './create.js';
import type { SessionManager } from './manager.js';
import {
  agentFromArgv, inspectForeground, processCwd, readProcessTable, type Foreground, type ProcessRow,
} from './process-info.js';
import { agentResumeArgs, planResume, quoteForShell } from './resume.js';
import type { Session, SessionSettingsPatch } from './session.js';

/**
 * Bring sessions back after the server restarts.
 *
 * Processes die with the server, so this saves what is needed to start them
 * again: the shell, its directory, and what was running in front. Agents reopen
 * their conversation, plain ssh/tmux connections reconnect, and any other
 * command is typed but left for the user to confirm.
 */
interface SavedSession {
  id: string;
  name: string;
  tool: string;
  args: string[];
  cwd: string;
  parentId?: string;
  settings?: SessionSettingsPatch;
  foreground?: Foreground;
}

interface SavedState {
  version: 1;
  savedAt: number;
  tabOrder?: string[];
  sessions: SavedSession[];
}

const SAVE_INTERVAL_MS = 20_000;
/** A machine shutting down ends the shells shortly before the server. */
const ENDED_GRACE_MS = 30_000;
/** Time for a restored shell to start and run its resume command. */
const RESUME_START_MS = 20_000;
const LSOF_CACHE_MS = 120_000;
const TYPE_QUIET_MS = 600;
const TYPE_DEADLINE_MS = 10_000;
const OLD_PROCESS_WAIT_MS = 8_000;

export function sessionStatePath(port: number): string {
  return join(getConfigDir(), `sessions-${port}.json`);
}

function writeState(path: string, state: SavedState): void {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(state, null, 1), { mode: 0o600 });
  renameSync(temporary, path);
}

function readState(path: string): SavedState | null {
  if (!existsSync(path)) return null;
  try {
    const state = JSON.parse(readFileSync(path, 'utf8')) as SavedState;
    const valid = state?.version === 1 && Array.isArray(state.sessions) && state.sessions.every((s) => (
      typeof s?.id === 'string' && s.id && Buffer.byteLength(s.id) <= 255 && typeof s.name === 'string'
      && typeof s.tool === 'string' && typeof s.cwd === 'string'
      && Array.isArray(s.args) && s.args.every((arg) => typeof arg === 'string')
    ));
    if (!valid) throw new Error('unexpected contents');
    return state;
  } catch (error) {
    // Keep it for inspection; the next save would overwrite it.
    renameSync(path, `${path}.bad`);
    console.error(`[swarmie] Could not read saved sessions (${String(error)}); kept as ${path}.bad`);
    return null;
  }
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

export class SessionStore {
  private timer: ReturnType<typeof setInterval> | null = null;
  private soon: ReturnType<typeof setTimeout> | null = null;
  private saving: Promise<void> | null = null;
  private frozen = false;
  private saved = new Map<string, SavedSession>();
  private inspected = new Map<string, { at: number; command: string; foreground: Foreground | null }>();
  /** Restored programs not seen running yet; another restart must not lose them. */
  private resuming = new Map<string, { at: number; foreground: Foreground }>();
  private readonly path: string;
  private readonly changed = (): void => {
    if (this.frozen || this.soon) return;
    this.soon = setTimeout(() => { this.soon = null; void this.save(); }, 500);
    this.soon.unref();
  };

  constructor(private readonly manager: SessionManager, port: number) {
    this.path = sessionStatePath(port);
  }

  start(): void {
    this.manager.on('session:added', this.changed);
    this.manager.on('session:removed', this.changed);
    this.timer = setInterval(() => void this.save(), SAVE_INTERVAL_MS);
    this.timer.unref();
  }

  /** Save once more, then stop: sessions killed by the shutdown must stay in the file. */
  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    if (this.soon) clearTimeout(this.soon);
    this.manager.off('session:added', this.changed);
    this.manager.off('session:removed', this.changed);
    await this.saving;
    await this.save();
    this.frozen = true;
  }

  save(): Promise<void> {
    if (this.frozen) return Promise.resolve();
    this.saving ??= this.writeSnapshot()
      .catch((error) => console.error(`[swarmie] Could not save sessions: ${String(error)}`))
      .finally(() => { this.saving = null; });
    return this.saving;
  }

  private async writeSnapshot(): Promise<void> {
    const sessions = this.manager.getAllSessions().filter((session) => session.launch);
    const table = process.platform === 'win32' || sessions.length === 0
      ? new Map<number, ProcessRow>()
      : await readProcessTable();
    const next = new Map<string, SavedSession>();
    for (const session of sessions) {
      const previous = this.saved.get(session.id);
      if (session.status === 'completed' || session.status === 'error') {
        if (previous && Date.now() - (session.info.endTime ?? 0) < ENDED_GRACE_MS) next.set(session.id, previous);
        continue;
      }
      next.set(session.id, await this.describe(session, table));
    }
    // A session closed while this was running must not come back.
    for (const id of next.keys()) if (!this.manager.getSession(id)) next.delete(id);
    this.saved = next;
    writeState(this.path, {
      version: 1, savedAt: Date.now(), tabOrder: this.manager.getTabOrder(), sessions: [...next.values()],
    });
  }

  private async describe(session: Session, table: Map<number, ProcessRow>): Promise<SavedSession> {
    const rootPid = session.adapter.rootPid;
    const seen = rootPid ? await this.inspect(session.id, rootPid, table) : null;
    const resuming = this.resuming.get(session.id);
    const starting = !!resuming && Date.now() - resuming.at < RESUME_START_MS;
    // A command typed but not confirmed stays on record until the user types.
    const untouched = !!resuming && !seen && session.msSinceUserInput > Date.now() - resuming.at;
    if (resuming && !starting && !untouched) this.resuming.delete(session.id);
    const foreground = starting || untouched ? resuming!.foreground : seen;
    const summary = session.summary;
    const local = summary.hostname === summary.initialHostname;
    const shellCwd = process.platform === 'linux' && rootPid ? await processCwd(rootPid) : null;
    return {
      id: session.id,
      name: session.name,
      tool: session.launch!.tool,
      args: session.launch!.args,
      cwd: foreground?.cwd ?? shellCwd ?? (local ? summary.cwd : summary.workspaceCwd ?? summary.cwd),
      ...(session.parentId ? { parentId: session.parentId } : {}),
      settings: {
        autoApprove: session.autoApprove, autoCompact: session.autoCompact, repeatEnabled: session.repeatEnabled,
        repeatCommand: session.repeatCommand, repeatIntervalSeconds: session.repeatIntervalSeconds,
        repeatClear: session.repeatClear, tags: [...session.tags],
      },
      ...(foreground ? { foreground } : {}),
    };
  }

  /** Off Linux every look costs an lsof, so an unchanged foreground is reused for a while. */
  private async inspect(id: string, rootPid: number, table: Map<number, ProcessRow>): Promise<Foreground | null> {
    const leader = table.get(table.get(rootPid)?.tpgid ?? -1);
    const command = `${leader?.pid}:${leader?.command}`;
    const cached = this.inspected.get(id);
    if (process.platform !== 'linux' && cached?.command === command && Date.now() - cached.at < LSOF_CACHE_MS
        && !command.includes('claude')) {
      return cached.foreground;
    }
    const foreground = await inspectForeground(rootPid, table);
    this.inspected.set(id, { at: Date.now(), command, foreground });
    return foreground;
  }

  /** Recreate the saved sessions under their old ids, so tabs and settings still match. */
  async restore(): Promise<number> {
    const state = readState(this.path);
    if (!state || state.sessions.length === 0) return 0;
    // Whatever fails to come back is still on record after the next save.
    writeState(`${this.path}.previous`, state);
    const survivors = await this.waitForOldProcesses(state.sessions);
    let count = 0;
    for (const saved of state.sessions) {
      if (this.manager.getSession(saved.id)) continue;
      try {
        this.recreate(saved, survivors.has(saved.id));
        count++;
      } catch (error) {
        console.error(`[swarmie] Could not restore session ${saved.name}: ${String(error)}`);
      }
    }
    if (Array.isArray(state.tabOrder)) this.manager.setTabOrder(state.tabOrder.filter((id) => typeof id === 'string'));
    return count;
  }

  private recreate(saved: SavedSession, stillRunning: boolean): void {
    const cwdExists = isDirectory(saved.cwd);
    const direct = isAgentTool(saved.tool);
    const plan = saved.foreground ? planResume(saved.foreground) : null;
    const canRun = plan?.run === true && cwdExists && !stillRunning;
    const args = direct
      ? agentResumeArgs(saved.tool, saved.args, canRun ? saved.foreground?.conversationId : undefined)
      : saved.args;
    const session = createManagedSession(this.manager, {
      id: saved.id, name: saved.name, tool: saved.tool, args, parentId: saved.parentId,
      cwd: cwdExists ? saved.cwd : homedir(),
      prepare: (created) => { if (saved.settings) created.setSettings(saved.settings); },
    });
    // Keep the launch the user asked for, not the resume flags of this restart.
    session.launch = { tool: saved.tool, args: saved.args };
    this.saved.set(saved.id, saved);
    if (saved.foreground) this.resuming.set(saved.id, { at: Date.now(), foreground: saved.foreground });
    if (!direct && plan) typeWhenReady(session, quoteForShell(plan.argv) + (canRun ? '\r' : ''));
  }

  /** Two processes on one conversation would interleave, so give old ones time to exit. */
  private async waitForOldProcesses(sessions: SavedSession[]): Promise<Set<string>> {
    const agents = sessions.filter((session) => session.foreground?.agent);
    if (agents.length === 0 || process.platform === 'win32') return new Set();
    const deadline = Date.now() + OLD_PROCESS_WAIT_MS;
    for (;;) {
      const table = await readProcessTable().catch(() => new Map<number, ProcessRow>());
      const alive = new Set(agents.filter((session) => {
        const row = table.get(session.foreground!.pid);
        return row && agentFromArgv(row.command.split(/\s+/))?.agent === session.foreground!.agent;
      }).map((session) => session.id));
      if (alive.size === 0 || Date.now() >= deadline) return alive;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

/** Type once the shell has printed its prompt and gone quiet. */
function typeWhenReady(session: Session, text: string): void {
  let quiet: ReturnType<typeof setTimeout> | undefined;
  const finish = (): void => {
    clearTimeout(quiet);
    clearTimeout(deadline);
    session.off('event', onEvent);
    if (session.status !== 'completed' && session.status !== 'error') session.adapter.write(text);
  };
  const onEvent = (event: { type: string }): void => {
    if (event.type !== 'raw:output') return;
    clearTimeout(quiet);
    quiet = setTimeout(finish, TYPE_QUIET_MS);
  };
  const deadline = setTimeout(finish, TYPE_DEADLINE_MS);
  session.on('event', onEvent);
}

/**
 * Save the sessions of a running server that is too old to do it itself, by
 * looking at its child processes. Names, tags and settings are not recoverable.
 */
export async function snapshotRunningServer(port: number, force = false): Promise<{ path: string; sessions: SavedSession[] }> {
  const serverPid = Number(readFileSync(getLockPath(port), 'utf8').trim());
  const table = await readProcessTable();
  if (!table.has(serverPid)) throw new Error(`No server is running on port ${port}`);
  const path = sessionStatePath(port);
  if (!force && existsSync(path) && Date.now() - statSync(path).mtimeMs < 3 * SAVE_INTERVAL_MS) {
    throw new Error('This server already saves its sessions by itself');
  }
  const sessions: SavedSession[] = [];
  for (const row of table.values()) {
    if (row.ppid !== serverPid || /^\?+$/.test(row.tty)) continue;
    const foreground = await inspectForeground(row.pid, table);
    const [command, ...args] = row.command.trim().split(/\s+/);
    const agent = agentFromArgv([command, ...args]);
    const id = nanoid(12);
    sessions.push({
      id,
      name: `${agent?.agent ?? command}-${id.slice(0, 6)}`,
      tool: agent?.agent ?? command,
      args: agent?.args ?? args,
      cwd: foreground?.cwd ?? await processCwd(row.pid) ?? homedir(),
      ...(foreground ? { foreground } : {}),
    });
  }
  writeState(path, { version: 1, savedAt: Date.now(), sessions });
  return { path, sessions };
}
