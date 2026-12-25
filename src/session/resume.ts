import { agentFromArgv, programName, type Foreground } from './process-info.js';

export interface ResumeCommand {
  argv: string[];
  /** Safe to run unattended. Otherwise it is only typed, for the user to confirm. */
  run: boolean;
}

/**
 * Flags worth carrying over, with how many values each takes. Anything else is
 * dropped: an unknown flag could swallow the resume id, and a positional
 * argument is a prompt that would be sent a second time.
 */
const KEPT_FLAGS: Record<string, Record<string, 0 | 1>> = {
  claude: {
    '--model': 1, '--permission-mode': 1, '--effort': 1, '--settings': 1, '--mcp-config': 1, '--agent': 1, '--setting-sources': 1,
    '--dangerously-skip-permissions': 0, '--allow-dangerously-skip-permissions': 0, '--ide': 0, '--chrome': 0, '--no-chrome': 0,
  },
  codex: {
    '-m': 1, '--model': 1, '-c': 1, '--config': 1, '-p': 1, '--profile': 1, '-s': 1, '--sandbox': 1,
    '-a': 1, '--ask-for-approval': 1, '--full-auto': 0, '--yolo': 0, '--search': 0, '--no-alt-screen': 0,
    '--dangerously-bypass-approvals-and-sandbox': 0,
  },
  omp: { '--model': 1, '--profile': 1, '--approval-mode': 1, '--thinking': 1 },
  gemini: { '-m': 1, '--model': 1, '-y': 0, '--yolo': 0, '--approval-mode': 1 },
};

function keptFlags(agent: string, args: string[]): string[] {
  const known = KEPT_FLAGS[agent] ?? {};
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const [flag] = args[i].split('=', 1);
    if (!Object.hasOwn(known, flag)) continue;
    kept.push(args[i]);
    if (known[flag] === 1 && !args[i].includes('=') && i + 1 < args.length) kept.push(args[++i]);
  }
  return kept;
}

export function agentResumeArgs(agent: string, args: string[], conversationId?: string): string[] {
  const kept = keptFlags(agent, args);
  if (!conversationId) return kept;
  if (agent === 'claude') return ['--resume', conversationId, ...kept];
  if (agent === 'codex') return ['resume', ...kept, conversationId];
  if (agent === 'omp') return [`--resume=${conversationId}`, ...kept];
  return kept;
}

const SSH_VALUE_FLAGS = 'BbcDEeFIiJLlmOopPQRSWw';

/** `ssh [flags] host` without a remote command, which might not be safe to repeat. */
function isPlainSsh(args: string[]): boolean {
  let host = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (host) return false;
    if (!arg.startsWith('-')) { host = true; continue; }
    const at = [...arg.slice(1)].findIndex((flag) => SSH_VALUE_FLAGS.includes(flag));
    if (at >= 0 && at === arg.length - 2) i++;
  }
  return host;
}

export function planResume(foreground: Foreground): ResumeCommand | null {
  const { argv, exact, conversationId } = foreground;
  // Typed into a terminal: control characters would act as keystrokes.
  // eslint-disable-next-line no-control-regex
  if (argv.length === 0 || argv.some((arg) => /[\u0000-\u001f\u007f]/.test(arg)) || argv.join(' ').length > 2_000) return null;
  // Without exact argv, only trust words that quoting could not have changed.
  const reliable = exact || argv.every((arg) => /^[\w@%+=:,./~-]+$/.test(arg));

  const known = agentFromArgv(argv);
  if (known) {
    if (conversationId) {
      return { argv: [known.agent, ...agentResumeArgs(known.agent, reliable ? known.args : [], conversationId)], run: true };
    }
    // Let the user pick the conversation; guessing could open someone else's.
    const picker = { claude: ['claude', '--resume'], codex: ['codex', 'resume'], omp: ['omp', '--resume'] }[known.agent];
    return { argv: picker ?? [known.agent], run: false };
  }

  const name = programName(argv);
  if (name === 'ssh') return { argv, run: reliable && isPlainSsh(argv.slice(1)) };
  if (name === 'tmux') return { argv, run: reliable && /^(?:a|at|attach|attach-session)$/.test(argv[1] ?? '') };
  return { argv, run: false };
}

export function quoteForShell(argv: string[]): string {
  return argv.map((arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`)).join(' ');
}
