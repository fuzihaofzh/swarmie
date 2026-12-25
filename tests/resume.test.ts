import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentFromArgv, inspectForeground, parseElapsed, parseProcessTable } from '../src/session/process-info.js';
import { agentResumeArgs, planResume, quoteForShell } from '../src/session/resume.js';
import { SessionStore, sessionStatePath } from '../src/session/store.js';
import { SessionManager } from '../src/session/manager.js';
import { createManagedSession } from '../src/session/create.js';
import { agentTaskTitle } from '../src/adapters/agent-title.js';

const ID = '01a298ab-4910-77d0-9906-489b935e8926';
const plan = (argv: string[], conversationId?: string, exact = true) => {
  const result = planResume({ pid: 1, argv, exact, cwd: '/tmp', ...(conversationId ? { conversationId } : {}) });
  return result && `${result.run ? 'run' : 'type'}: ${quoteForShell(result.argv)}`;
};

describe('resume commands', () => {
  it('reopens agent conversations with known flags and never repeats a prompt', () => {
    expect(plan(['claude', '--model', 'opus', 'fix the bug', '--resume', 'old', '-p'], ID)).toBe(`run: claude --resume ${ID} --model opus`);
    expect(plan(['node', '/x/bin/codex', '-c', 'a="b c"', 'do it'], ID)).toBe(`run: codex resume -c 'a="b c"' ${ID}`);
    expect(plan(['omp'], '/h/s.jsonl')).toBe('run: omp --resume=/h/s.jsonl');
    expect(plan(['claude', '--model', 'my prompt text?'], ID, false)).toBe(`run: claude --resume ${ID}`);
    expect(agentResumeArgs('claude', ['--model', 'opus', 'hello'])).toEqual(['--model', 'opus']);
  });

  it('only types what could be unsafe or ambiguous to run', () => {
    expect(plan(['claude'])).toBe('type: claude --resume');
    expect(plan(['agentcruise', 'omp', "it's done"])).toBe(`type: agentcruise omp 'it'\\''s done'`);
    expect(plan(['rm', '-rf', 'x'])).toBe('type: rm -rf x');
    expect(plan(['vim', 'a\nb'])).toBeNull();
  });

  it('reconnects plain ssh and tmux clients only', () => {
    expect(plan(['ssh', 'me@host'])).toBe('run: ssh me@host');
    expect(plan(['ssh', '-i', '/k', '-p', '2222', '-tA', '-oUser=x', 'host'])).toBe('run: ssh -i /k -p 2222 -tA -oUser=x host');
    expect(plan(['ssh', 'host', 'reboot'])).toBe('type: ssh host reboot');
    expect(plan(['ssh', '-p', '22'])).toBe('type: ssh -p 22');
    expect(plan(['tmux', 'attach-session', '-t', 'drivers'])).toBe('run: tmux attach-session -t drivers');
    expect(plan(['tmux', 'kill-server'])).toBe('type: tmux kill-server');
  });
});

describe('process inspection', () => {
  it('parses ps output', () => {
    expect(parseElapsed('02-03:04:05')).toBe(2 * 86400 + 3 * 3600 + 4 * 60 + 5);
    const table = parseProcessTable('  10     1    12 pts/3    01:02 /bin/zsh\n  12    10    12 pts/3       5 claude --model opus\n');
    expect(table.get(10)).toEqual({ pid: 10, ppid: 1, tpgid: 12, tty: 'pts/3', age: 62, command: '/bin/zsh' });
    expect(agentFromArgv(['node', '/a/codex', 'x'])).toEqual({ agent: 'codex', args: ['x'] });
    expect(agentFromArgv(['node', '/a/agentcruise', 'omp'])).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('finds the conversation of a running Claude, and nothing at a shell prompt', async () => {
    const pid = 4_000_001;
    const directory = join(process.env.SWARMIE_CONFIG_DIR!, 'claude');
    mkdirSync(join(directory, 'sessions'), { recursive: true });
    writeFileSync(join(directory, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: ID, cwd: '/work' }));
    vi.stubEnv('CLAUDE_CONFIG_DIR', directory);
    const table = parseProcessTable(`4000000 1 ${pid} ttys001 10:00 /bin/zsh\n${pid} 4000000 ${pid} ttys001 05:00 claude\n4000002 1 4000002 ttys002 10:00 /bin/zsh`);
    expect(await inspectForeground(4_000_000, table)).toMatchObject({ agent: 'claude', conversationId: ID, cwd: '/work' });
    expect(await inspectForeground(4_000_002, table)).toBeNull();
    vi.unstubAllEnvs();
  });
});

describe.skipIf(process.platform === 'win32')('SessionStore', () => {
  const managers: SessionManager[] = [];
  const makeManager = () => { const manager = new SessionManager(); managers.push(manager); return manager; };
  afterEach(() => { for (const manager of managers.splice(0)) for (const s of manager.getAllSessions()) s.kill(); });

  it('brings sessions back with their id, name and settings, but not closed ones', async () => {
    const port = 45_001;
    const first = makeManager();
    const store = new SessionStore(first, port);
    store.start();
    const kept = createManagedSession(first, { tool: '/bin/sh', cwd: '/tmp', name: 'kept' });
    kept.setSettings({ autoApprove: true, tags: ['x'] });
    const closed = createManagedSession(first, { tool: '/bin/sh', cwd: '/tmp', name: 'closed' });
    closed.kill();
    first.removeSession(closed.id);
    await store.close();
    kept.kill();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await store.save(); // must not record the shutdown
    expect(JSON.parse(readFileSync(sessionStatePath(port), 'utf8')).sessions).toHaveLength(1);

    const second = makeManager();
    expect(await new SessionStore(second, port).restore()).toBe(1);
    expect(second.getSession(kept.id)).toMatchObject({ name: 'kept', autoApprove: true, tags: ['x'] });
  });

  it('keeps the conversation when restarted again before it could resume', async () => {
    const path = sessionStatePath(45_003);
    const foreground = { pid: 4_000_009, argv: ['claude'], exact: true, cwd: '/tmp', agent: 'claude', conversationId: ID };
    writeFileSync(path, JSON.stringify({ version: 1, savedAt: 1, sessions: [{ id: 's', name: 's', tool: '/bin/sh', args: [], cwd: '/tmp', foreground }] }));
    const store = new SessionStore(makeManager(), 45_003);
    await store.restore();
    await store.close();
    expect(JSON.parse(readFileSync(path, 'utf8')).sessions[0].foreground).toEqual(foreground);
  });

  it('sets an unreadable file aside instead of failing to start', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const path = sessionStatePath(45_002);
    writeFileSync(path, '{"version":1,"sessions":[{}]}');
    expect(await new SessionStore(makeManager(), 45_002).restore()).toBe(0);
    expect(existsSync(`${path}.bad`)).toBe(true);
    vi.restoreAllMocks();
  });
});

describe('agentTaskTitle', () => {
  it('keeps the task and drops spinners, brands and shell titles', () => {
    expect(agentTaskTitle('claude', '⠋ Fix login redirect', '/w/app')).toBe('Fix login redirect');
    expect(agentTaskTitle('omp', 'π ⠋ Fix bug', '/w/app')).toBe('Fix bug');
    for (const title of ['✳ Claude Code', 'app', 'me@host:~/w/app', '~/w/app', 'claude --resume x', '']) {
      expect(agentTaskTitle('claude', title, '/w/app')).toBe('');
    }
    expect(agentTaskTitle('/bin/zsh', 'Fix login', '/w')).toBe('');
  });
});
