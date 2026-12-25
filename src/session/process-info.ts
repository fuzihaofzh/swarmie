import { execFile } from 'node:child_process';
import { readFile, readdir, readlink, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { shellBasename } from '../cli/shell.js';
import { isAgentTool } from '../adapters/agent-title.js';

const run = promisify(execFile);
const PS = '/bin/ps';

export interface ProcessRow {
  pid: number;
  ppid: number;
  /** Process group that currently owns this process's terminal. */
  tpgid: number;
  tty: string;
  /** Seconds since start. */
  age: number;
  command: string;
}

export interface Foreground {
  pid: number;
  argv: string[];
  /** False when argv was split from a flat string and may have lost quoting. */
  exact: boolean;
  cwd: string | null;
  /** Set when the program is a known agent running directly, not under a wrapper. */
  agent?: string;
  conversationId?: string;
}

export function parseElapsed(text: string): number {
  const [clock, days = '0'] = text.split('-').reverse();
  return clock.split(':').reduce((total, part) => total * 60 + Number(part), 0) + Number(days) * 86_400;
}

export function parseProcessTable(output: string): Map<number, ProcessRow> {
  const table = new Map<number, ProcessRow>();
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match) continue;
    table.set(Number(match[1]), {
      pid: Number(match[1]), ppid: Number(match[2]), tpgid: Number(match[3]),
      tty: match[4], age: parseElapsed(match[5]), command: match[6],
    });
  }
  return table;
}

export async function readProcessTable(): Promise<Map<number, ProcessRow>> {
  const { stdout } = await run(PS, ['-axww', '-o', 'pid=,ppid=,tpgid=,tty=,etime=,command='], {
    timeout: 5_000, maxBuffer: 32 * 1024 * 1024,
  });
  return parseProcessTable(stdout);
}

export async function processCwd(pid: number): Promise<string | null> {
  try {
    if (process.platform === 'linux') return await readlink(`/proc/${pid}/cwd`);
    const { stdout } = await run('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { timeout: 3_000 });
    return /^n(\/.*)$/m.exec(stdout)?.[1] ?? null;
  } catch {
    return null;
  }
}

async function readArgv(row: ProcessRow): Promise<{ argv: string[]; exact: boolean }> {
  if (process.platform === 'linux') {
    try {
      const argv = (await readFile(`/proc/${row.pid}/cmdline`, 'utf8')).replace(/\0$/, '').split('\0');
      if (argv[0]) return { argv, exact: true };
    } catch { /* fall back to ps */ }
  }
  return { argv: row.command.trim().split(/\s+/), exact: false };
}

/** `claude …`, or `node /path/bin/codex …`. */
export function agentFromArgv(argv: string[]): { agent: string; args: string[] } | null {
  const start = /^(?:node|bun)$/.test(shellBasename(argv[0] ?? '')) ? 1 : 0;
  const name = shellBasename(argv[start] ?? '').replace(/\.[cm]?js$/, '');
  return isAgentTool(name) ? { agent: name, args: argv.slice(start + 1) } : null;
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID_RE = new RegExp(`^${UUID}$`, 'i');
const ROLLOUT_RE = new RegExp(`/rollout-[^/]*-(${UUID})\\.jsonl$`, 'i');

/** Claude Code records each running process and its current conversation. */
async function claudeConversation(pid: number): Promise<{ id: string; cwd?: string } | null> {
  try {
    const directory = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    const data = JSON.parse(await readFile(join(directory, 'sessions', `${pid}.json`), 'utf8')) as Record<string, unknown>;
    if (data.pid !== pid || typeof data.sessionId !== 'string' || !UUID_RE.test(data.sessionId)) return null;
    return { id: data.sessionId, ...(typeof data.cwd === 'string' ? { cwd: data.cwd } : {}) };
  } catch {
    return null;
  }
}

function descendants(pid: number, table: Map<number, ProcessRow>): number[] {
  const found = [pid];
  for (let i = 0; i < found.length; i++) {
    for (const row of table.values()) if (row.ppid === found[i]) found.push(row.pid);
  }
  return found;
}

/** Codex keeps its rollout file open. Several open rollouts (sub-agents) are ambiguous. */
async function codexConversation(pid: number, table: Map<number, ProcessRow>): Promise<string | null> {
  const ids = new Set<string>();
  const note = (path: string): void => {
    const id = ROLLOUT_RE.exec(path)?.[1];
    if (id) ids.add(id);
  };
  const pids = descendants(pid, table);
  try {
    if (process.platform === 'linux') {
      for (const candidate of pids) {
        const directory = `/proc/${candidate}/fd`;
        for (const fd of await readdir(directory).catch(() => [])) {
          note(await readlink(join(directory, fd)).catch(() => ''));
        }
      }
    } else {
      const { stdout } = await run('/usr/sbin/lsof', ['-p', pids.join(','), '-Fn'], { timeout: 5_000, maxBuffer: 8 * 1024 * 1024 });
      stdout.split('\n').forEach((line) => note(line));
    }
  } catch { /* unknown */ }
  return ids.size === 1 ? [...ids][0] : null;
}

/** OMP leaves a breadcrumb per terminal: line 1 is the cwd, line 2 the session file. */
async function ompConversation(row: ProcessRow): Promise<string | null> {
  try {
    const path = join(homedir(), '.omp', 'agent', 'terminal-sessions', row.tty.replace(/^\/dev\//, '').replaceAll('/', '-'));
    // An older process on the same terminal may have left it.
    if ((await stat(path)).mtimeMs < Date.now() - (row.age + 2) * 1000) return null;
    const session = (await readFile(path, 'utf8')).split('\n')[1]?.trim();
    return session && /^\/.+\.jsonl$/.test(session) ? session : null;
  } catch {
    return null;
  }
}

/** The program in front in a session's terminal, or null at a shell prompt. */
export async function inspectForeground(rootPid: number, table: Map<number, ProcessRow>): Promise<Foreground | null> {
  const root = table.get(rootPid);
  const row = root && table.get(root.tpgid);
  if (!root || !row) return null;
  const { argv, exact } = await readArgv(row);
  const known = agentFromArgv(argv);
  if (row.pid === rootPid && !known) return null;
  let cwd = await processCwd(row.pid);
  let conversationId: string | null = null;
  if (known?.agent === 'claude') {
    const conversation = await claudeConversation(row.pid);
    conversationId = conversation?.id ?? null;
    // Claude files conversations by launch directory; --resume needs the same one.
    cwd = conversation?.cwd ?? cwd;
  } else if (known?.agent === 'codex') {
    conversationId = await codexConversation(row.pid, table);
  } else if (known?.agent === 'omp') {
    conversationId = await ompConversation(row);
  }
  return {
    pid: row.pid, argv, exact, cwd,
    ...(known ? { agent: known.agent } : {}),
    ...(conversationId ? { conversationId } : {}),
  };
}

export function programName(argv: string[]): string {
  return basename(argv[0] ?? '');
}
