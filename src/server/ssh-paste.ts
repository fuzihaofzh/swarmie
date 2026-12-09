import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

/**
 * Pasting an image into a terminal whose foreground program is `ssh host`.
 *
 * The agent then runs on `host`, not on this machine: an image saved here and
 * pasted as a path points at a file the agent cannot see. Instead copy the
 * image to `host` over a fresh ssh connection to the same destination (same
 * user, port, identity, jump host, config and control socket) and paste the
 * path it has there. CLIs such as Claude Code turn a pasted image path into an
 * image attachment, so the user gets their picture, not a dead path.
 */

/** ssh options worth keeping for the upload: they decide where and how to connect. */
const KEEP_WITH_ARG = new Set(['-F', '-i', '-J', '-l', '-o', '-p', '-S', '-c', '-m', '-b', '-B']);
const KEEP_FLAGS = new Set(['-4', '-6', '-C', '-q']);
/** Options that take an argument but describe the interactive session only. */
const DROP_WITH_ARG = new Set(['-D', '-E', '-e', '-I', '-L', '-O', '-Q', '-R', '-W', '-w']);

export interface SshTarget {
  /** Connection options to reuse, in order. */
  options: string[];
  /** `[user@]host` or `ssh://...`, as typed. */
  destination: string;
}

/**
 * The destination and connection options of an `ssh` argv, or null if the
 * argv is not a plain ssh client invocation we can safely reuse.
 */
export function parseSshCommand(argv: string[]): SshTarget | null {
  if (argv.length < 2) return null;
  const program = argv[0].split('/').pop() ?? '';
  if (program !== 'ssh') return null;

  const options: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      return argv[i + 1] ? { options, destination: argv[i + 1] } : null;
    }
    if (!arg.startsWith('-') || arg === '-') {
      return { options, destination: arg };
    }
    // `-p2222` style: option letter with its value attached.
    const flag = arg.slice(0, 2);
    const attached = arg.length > 2 ? arg.slice(2) : null;
    if (KEEP_WITH_ARG.has(flag) || DROP_WITH_ARG.has(flag)) {
      const value = attached ?? argv[++i];
      if (value === undefined) return null;
      if (KEEP_WITH_ARG.has(flag)) options.push(flag, value);
      continue;
    }
    // Bundled no-argument flags (`-tt`, `-AX`, `-4C`): keep the ones that matter.
    for (const letter of arg.slice(1)) {
      const single = `-${letter}`;
      if (KEEP_FLAGS.has(single)) options.push(single);
    }
  }
  return null;
}

const UPLOAD_TIMEOUT_MS = 20_000;

/**
 * Write `image` to `~/.swarmie/clipboard/` on the ssh target and return the
 * absolute path it has there. Never prompts: a destination that would need a
 * password or a host-key confirmation fails fast instead of hanging.
 */
export function uploadImageOverSsh(
  target: SshTarget,
  extension: string,
  image: Buffer,
  run: typeof spawn = spawn,
): Promise<string> {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `${timestamp}-${randomUUID().slice(0, 8)}.${extension}`;
  // Runs in the remote user's login shell; keep it POSIX and quote-free.
  const remote = `umask 077 && mkdir -p ~/.swarmie/clipboard && cat > ~/.swarmie/clipboard/${filename} && cd ~/.swarmie/clipboard && pwd`;
  const args = [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=8',
    ...target.options,
    '-T',
    target.destination,
    remote,
  ];

  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = run('ssh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (err: Error | null, path?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(path!);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error(`timed out copying the image to ${target.destination}`));
    }, UPLOAD_TIMEOUT_MS);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.once('error', (err) => finish(err));
    child.once('close', (code) => {
      const dir = stdout.trim().split('\n').pop()?.trim() ?? '';
      if (code === 0 && dir.startsWith('/')) {
        finish(null, `${dir}/${filename}`);
        return;
      }
      const reason = stderr.trim().split('\n').pop() || `ssh exited with code ${code}`;
      finish(new Error(`could not copy the image to ${target.destination}: ${reason}`));
    });
    child.stdin?.on('error', () => { /* reported via close */ });
    child.stdin?.end(image);
  });
}
