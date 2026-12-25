import * as pty from 'node-pty';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { BaseAdapter, buildSpawnEnv, matchesAgentIdleScreen, matchesBusyScreen } from './base.js';
import type {
  AdapterInfo,
  RawOutputData,
  SessionStartData,
  SessionEndData,
  ToolDetectData,
} from './types.js';
import { ESC_CHAR, BEL_CHAR, OSC_ANY_RE, CSI_RE, ESC_OTHER_RE, CONTROL_CHARS_RE } from './ansi.js';
import * as PROF from '../server/profile.js';
import { findWindowsShell, isPowerShell, powerShellArgs, powerShellPromptMarker, shellBasename } from '../cli/shell.js';
import { OMP_TITLE_PATTERN } from '../detection/manifests/omp.js';

const execFileAsync = promisify(execFile);

// Match each tool by its startup *banner*, not a bare mention. A bare /claude/i
// or /codex/i also fires on a directory named "claude", an OSC title carrying the
// cwd, or an icon label — so detection has to key off text only the real CLI
// prints on launch:
//   Claude Code — "Claude Code v2.0.1" (product name + version)
//   Codex      — "OpenAI Codex (v0.144.6)" inside its startup box
//   Gemini CLI — the "Gemini CLI" footer/banner
const TOOL_SIGNATURES: { pattern: RegExp; tool: string; displayName: string }[] = [
  // \s* between every word: Claude's UI positions each word with a cursor-move
  // escape (\e[NG) rather than spaces, so once CSI is stripped the words fuse —
  // "Claude Code v2.1.212" arrives as "ClaudeCodev2.1.212". Verified against a
  // live PTY capture of the startup banner.
  { pattern: /Claude\s*Code\s*v\d/i, tool: 'claude', displayName: 'Claude Code' },
  { pattern: /OpenAI Codex\s*\(v/i, tool: 'codex', displayName: 'Codex' },
  { pattern: /Gemini CLI/i, tool: 'gemini', displayName: 'Gemini' },
  // Current OMP uses a block wordmark; older releases print a versioned name.
  { pattern: /(?:\b(?:oh[ -]my[ -]pi|omp)\s+v\d+\.\d+|▄▀▀▄\s+█▀▄▀▄\s+█▀▀▄)/i, tool: 'omp', displayName: 'Oh My Pi' },
];

const OSC_PAYLOAD_RE = new RegExp(
  `${ESC_CHAR}\\]\\d+;([^${BEL_CHAR}${ESC_CHAR}]*?)(?:${BEL_CHAR}|${ESC_CHAR}\\\\)`,
  'g',
);
// Shell integrations emit OSC 133;A at the beginning of a prompt. OSC 7 is a
// less specific fallback, but in interactive shells it is likewise normally
// emitted by precmd just before the prompt. Seeing either after a detected
// agent has been running gives us a lifecycle boundary that plain rendered
// prompt text cannot provide reliably across arbitrary zsh/bash themes.
const OSC_SHELL_PROMPT_RE = new RegExp(
  `${ESC_CHAR}\\](?:133;A(?:;[^${BEL_CHAR}${ESC_CHAR}]*)?|7;file://[^${BEL_CHAR}${ESC_CHAR}]*)(?:${BEL_CHAR}|${ESC_CHAR}\\\\)`,
);
const AGENT_CRUISE_EXIT_LINE = 'AgentCruise exited.';
// OSC 133;C: "command output starts". A shell only sends it after the user
// runs a command, never right after its own prompt marker.
const OSC_COMMAND_START = `${ESC_CHAR}]133;C`;
const OSC_CWD_RE = new RegExp(`${ESC_CHAR}\\]7;file://`);
/** Quiet window that separates a real shell prompt from an app's OSC 133 zone. */
const PROMPT_ZONE_SETTLE_MS = 100;
const INTERACTIVE_SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'tcsh', 'csh', 'ksh', 'dash', 'pwsh', 'powershell', 'cmd']);
const SHELL_RETURN_PROBE_INTERVAL_MS = 1_000;
/** Recent stripped output kept for banner matching (enough for any startup banner). */
const DETECT_WINDOW_CHARS = 8000;

function isInteractiveShellCommand(command: string): boolean {
  return INTERACTIVE_SHELLS.has(shellBasename(command));
}

/**
 * Generic adapter — runs any command via PTY.
 * Used when the tool name doesn't match a registered adapter.
 */
export class GenericAdapter extends BaseAdapter {
  private ptyProcess: pty.IPty | null = null;
  private command: string;
  private _detectedTool: string | null = null;
  /** Rolling buffer of stripped text scanned for a tool's startup banner. */
  private _detectBuf = '';
  private _detectRawTail = '';
  /** Small cross-chunk tails for shell-return markers (PTY reads may split at
   *  any byte, including in the middle of an OSC sequence or exit line). */
  private _shellReturnRawTail = '';
  private _shellReturnTextTail = '';
  private _powerShellPromptTail = '';
  private _atPowerShellPrompt = false;
  /**
   * Poll while an agent owns an interactive shell, including normal exits
   * without OSC prompt integration. Only return to shell mode once the parent
   * shell actually owns the terminal foreground process group again.
   */
  private _shellReturnProbeTimer: ReturnType<typeof setInterval> | null = null;
  private _shellReturnProbeInFlight = false;
  /**
   * A bare OSC 133;A seen while an agent owns the terminal, not yet trusted.
   * OMP wraps every rendered user message in its own A…B C D;0 zone, so an
   * A alone does not mean the shell is back; a real prompt is followed by
   * quiet, an app zone by 133;C within the same render. (User input is no
   * confirmation: the viewer's automatic query replies arrive the same way.) Confirmed after PROMPT_ZONE_SETTLE_MS, cancelled by a 133;C.
   */
  private _pendingShellReturn: ReturnType<typeof setTimeout> | null = null;
  /**
   * Whether we're still scanning output for a startup banner. Active from launch
   * (a wrapper that boots straight into the tool prints its banner before any
   * keystroke) and re-armed on each Enter (a shell wrapper only launches the tool
   * after the user types its name). Latches off for that tool's lifetime, so a
   * Claude session that later prints "OpenAI Codex" can't flip its identity;
   * a verified return to the parent shell resets it for the next command.
   */
  private _detectActive = true;

  constructor(command: string, options: ConstructorParameters<typeof BaseAdapter>[0]) {
    super(options);
    this.command = command;
  }

  get info(): AdapterInfo {
    const sig = TOOL_SIGNATURES.find((s) => s.tool === this._detectedTool);
    return {
      name: this._detectedTool ?? this.command,
      displayName: sig?.displayName ?? (isPowerShell(this.command)
        ? shellBasename(this.command) === 'pwsh' ? 'PowerShell 7' : 'Windows PowerShell'
        : this.command),
      icon: this._detectedTool ? '' : '\u{1F527}',
      command: this.command,
      supportsStructured: false,
    };
  }

  get isRunning(): boolean {
    return this.ptyProcess !== null && this._status !== 'completed' && this._status !== 'error';
  }

  start(): void {
    this._startTime = Date.now();
    const args = isPowerShell(this.command) ? powerShellArgs(this.toolArgs, this.sessionId) : this.toolArgs;
    const command = process.platform === 'win32' && isPowerShell(this.command) && !/[\\/]/.test(this.command)
      ? findWindowsShell(shellBasename(this.command) as 'pwsh' | 'powershell')
      : this.command;

    this.emitEvent('session:start', {
      tool: this.command,
      command: [command, ...args],
      cwd: this.cwd,
    } satisfies SessionStartData);

    this.setStatus('running');

    this.ptyProcess = pty.spawn(command, args, {
      name: 'xterm-256color',
      cols: this.cols,
      rows: this.rows,
      cwd: this.cwd,
      env: buildSpawnEnv(this.sessionId),
    });
    this.startCwdTracking(this.ptyProcess.pid);

    this.ptyProcess.onData((data: string) => this.handlePtyData(data));

    this.ptyProcess.onExit(({ exitCode, signal }) => {
      this.stopShellReturnProbe();
      this.cancelPendingShellReturn();
      this.clearIdleTimer();
      this.setStatus(exitCode === 0 ? 'completed' : 'error');
      this.emitEvent('session:end', {
        exitCode,
        signal: signal !== undefined ? String(signal) : null,
      } satisfies SessionEndData);
      this.ptyProcess = null;
      this.disposeScreen();
    });
  }

  write(data: string): void {
    this._atPowerShellPrompt = false;
    this.ptyProcess?.write(data);
    this.handleUserInput(data);
    if (this._detectedTool && data.includes('\x03')) {
      this.startShellReturnProbe();
    }
    // On Enter, re-arm banner scanning for the command about to run — but never
    // after a tool is already locked in, so its own output can't re-trigger detection.
    if (!this._detectedTool && (data.includes('\r') || data.includes('\n'))) {
      this._detectActive = true;
      this._detectBuf = '';
      this._detectRawTail = '';
    }
  }

  protected applyResize(cols: number, rows: number): void {
    this.ptyProcess?.resize(cols, rows);
  }

  protected shouldSettleVisibleOutputToIdle(screenText: string): boolean {
    if (this._detectedTool) {
      if (matchesBusyScreen(screenText)) return false;
      return matchesAgentIdleScreen(screenText);
    }
    return isInteractiveShellCommand(this.command);
  }

  protected shouldTrackOscCwd(): boolean {
    return this._detectedTool === null;
  }

  protected shouldTreatScreenAsBusy(screenText: string): boolean {
    if (this._atPowerShellPrompt && !this._detectedTool) return false;
    return super.shouldTreatScreenAsBusy(screenText);
  }

  kill(signal?: string): void {
    this.ptyProcess?.kill(signal);
  }

  /** Process one PTY output chunk. Kept as one unit so lifecycle boundaries
   *  are evaluated in the same order as screen and OSC state. */
  private handlePtyData(data: string): void {
    const promptCandidate = this._powerShellPromptTail + data;
    const ownPowerShellPrompt = isPowerShell(this.command)
      && (promptCandidate.includes(powerShellPromptMarker(this.sessionId))
        || promptCandidate.includes(powerShellPromptMarker(this.sessionId, false)));
    this._powerShellPromptTail = ownPowerShellPrompt ? '' : promptCandidate.slice(-512);
    const tChunk = PROF.profiling ? PROF.nowNs() : 0n;
    // The 133;C that closes an app's prompt zone: the pending A was not a shell.
    if (this._pendingShellReturn && data.includes(OSC_COMMAND_START)) this.cancelPendingShellReturn();
    const hadDetectedTool = this._detectedTool !== null;
    this.detectTool(data);
    if (PROF.profiling) PROF.mark('pty.detectTool', tChunk, data.length, this.sessionId);

    const tAct = PROF.profiling ? PROF.nowNs() : 0n;
    this.handleActivityDetection(data);
    if (PROF.profiling) PROF.mark('pty.activityDetect', tAct, data.length, this.sessionId);

    // Restore shell mode before parsing this same chunk. Shell integrations
    // commonly put the prompt marker and its authoritative cwd in one PTY
    // write; parsing first would discard that cwd while the adapter still
    // believes the agent owns the terminal.
    if (hadDetectedTool && (ownPowerShellPrompt || (!isPowerShell(this.command) && this.didReturnToShell(data)))) {
      this.resetDetectedToolAtShellPrompt();
    }
    if (ownPowerShellPrompt) {
      this._atPowerShellPrompt = true;
      this.markShellPrompt();
    }

    const tOsc = PROF.profiling ? PROF.nowNs() : 0n;
    this.parseOSC(data);
    if (PROF.profiling) PROF.mark('pty.parseOSC', tOsc, data.length, this.sessionId);

    const tEmit = PROF.profiling ? PROF.nowNs() : 0n;
    this.emitEvent('raw:output', {
      data: Buffer.from(data).toString('base64'),
    } satisfies RawOutputData);
    if (PROF.profiling) {
      PROF.mark('pty.emit+base64', tEmit, data.length, this.sessionId);
      PROF.mark('pty.chunkTotal', tChunk, data.length, this.sessionId);
    }
  }

  private didReturnToShell(data: string): boolean {
    const rawCandidate = this._shellReturnRawTail + data;
    const shellPromptSignal = OSC_SHELL_PROMPT_RE.test(rawCandidate);
    // A complete signal is consumed now even if the busy-screen safety check
    // rejects it, so a nested tool shell cannot trigger a later false return.
    this._shellReturnRawTail = shellPromptSignal ? '' : rawCandidate.slice(-256);

    const visibleChunk = data
      .replace(OSC_ANY_RE, '')
      .replace(CSI_RE, '')
      .replace(ESC_OTHER_RE, '')
      .replace(/\r/g, '');
    this._shellReturnTextTail = (this._shellReturnTextTail + visibleChunk).slice(-512);
    const explicitWrapperExit = this._shellReturnTextTail
      .split('\n')
      .some((line) => line.trim() === AGENT_CRUISE_EXIT_LINE);
    if (explicitWrapperExit) return true;
    if (!shellPromptSignal) return false;

    // An interactive tool command can itself start a shell which emits OSC 7.
    // Do not treat that as the parent prompt while the live screen still has
    // an agent busy line or an approval card.
    if (!this.shellPromptScreenAllowsReturn()) return false;

    // A prompt marker without a cwd report may be the agent's own OSC 133
    // zone (OMP marks each user message with A…B C D;0). Its 133;C may sit
    // later in this chunk or in the next PTY read; only a quiet prompt is a
    // real shell. A cwd report (OSC 7) comes from a shell, so it stays
    // immediate, as does a prompt that already wraps a command start.
    if (OSC_CWD_RE.test(rawCandidate)) return true;
    const afterPrompt = rawCandidate.slice(rawCandidate.lastIndexOf(`${ESC_CHAR}]133;A`));
    if (afterPrompt.includes(OSC_COMMAND_START)) return false;
    this.cancelPendingShellReturn();
    this._pendingShellReturn = setTimeout(() => {
      this._pendingShellReturn = null;
      if (this._detectedTool && this.shellPromptScreenAllowsReturn()) this.resetDetectedToolAtShellPrompt();
    }, PROMPT_ZONE_SETTLE_MS);
    this._pendingShellReturn.unref?.();
    return false;
  }

  private shellPromptScreenAllowsReturn(): boolean {
    const screen = this.getScreenSnapshot();
    return !screen.promptVisible && !matchesBusyScreen(screen.recent);
  }

  private cancelPendingShellReturn(): void {
    if (!this._pendingShellReturn) return;
    clearTimeout(this._pendingShellReturn);
    this._pendingShellReturn = null;
  }

  private resetDetectedToolAtShellPrompt(): void {
    if (!this._detectedTool) return;
    this.stopShellReturnProbe();
    this.cancelPendingShellReturn();
    this._detectedTool = null;
    // Stay quiescent at the returned prompt. write() re-arms detection on the
    // next submitted command; scanning passive shell redraws here could latch
    // onto an old banner repainted from terminal history.
    this._detectActive = false;
    this._detectBuf = '';
    this._detectRawTail = '';
    this._shellReturnRawTail = '';
    this._shellReturnTextTail = '';
    this.setStatus('idle');
    this.emitEvent('tool:detect', {
      tool: this.command,
      displayName: this.command,
    } satisfies ToolDetectData);
  }

  private startShellReturnProbe(): void {
    // Windows has no POSIX foreground process groups; PowerShell emits OSC 133.
    if (process.platform === 'win32') return;
    if (!this._detectedTool || !this.ptyProcess || !isInteractiveShellCommand(this.command)) return;
    if (this._shellReturnProbeTimer) return;
    void this.probeForShellReturn();
    this._shellReturnProbeTimer = setInterval(
      () => void this.probeForShellReturn(),
      SHELL_RETURN_PROBE_INTERVAL_MS,
    );
    this._shellReturnProbeTimer.unref?.();
  }

  private stopShellReturnProbe(): void {
    if (this._shellReturnProbeTimer) {
      clearInterval(this._shellReturnProbeTimer);
      this._shellReturnProbeTimer = null;
    }
  }

  override async foregroundCommand(): Promise<string[] | null> {
    const shellPid = this.ptyProcess?.pid;
    if (!shellPid || process.platform === 'win32') return null;
    try {
      const { stdout } = await execFileAsync('/bin/ps', ['-o', 'tpgid=', '-p', String(shellPid)], { timeout: 1_000 });
      const leader = Number(stdout.trim());
      if (!(leader > 0)) return null;
      if (process.platform === 'linux') {
        // Exact argv, NUL-separated (ps would lose the quoting).
        const raw = await readFile(`/proc/${leader}/cmdline`, 'utf8');
        const argv = raw.split('\0').filter((part, i, all) => part !== '' || i < all.length - 1);
        return argv.length > 0 ? argv : null;
      }
      const { stdout: command } = await execFileAsync('/bin/ps', ['-o', 'command=', '-p', String(leader)], { timeout: 1_000 });
      const argv = command.trim().split(/\s+/).filter(Boolean);
      return argv.length > 0 ? argv : null;
    } catch {
      return null;
    }
  }

  private async probeForShellReturn(): Promise<void> {
    if (this._shellReturnProbeInFlight) return;
    if (!this._detectedTool || !this.ptyProcess) {
      this.stopShellReturnProbe();
      return;
    }

    // Cheap gate first: node-pty reads the terminal's foreground group leader
    // with tcgetpgrp + sysctl, no spawn. While an agent is in the foreground it
    // never carries the shell's name, so only confirm with `ps` when it does —
    // the name alone cannot tell the shell from a wrapper script in that shell.
    try {
      if (shellBasename(this.ptyProcess.process) !== shellBasename(this.command)) return;
    } catch {
      // Fall through to the authoritative process-group check.
    }

    const detectedTool = this._detectedTool;
    const shellPid = this.ptyProcess.pid;
    this._shellReturnProbeInFlight = true;
    try {
      const { stdout } = await execFileAsync(
        '/bin/ps',
        ['-o', 'pgid=', '-o', 'tpgid=', '-p', String(shellPid)],
        { timeout: 1_000 },
      );
      const [processGroupId, terminalForegroundGroupId] = stdout
        .trim()
        .split(/\s+/)
        .map(Number);
      const shellOwnsTerminal = processGroupId > 0
        && terminalForegroundGroupId > 0
        && processGroupId === terminalForegroundGroupId;
      if (shellOwnsTerminal && this.ptyProcess?.pid === shellPid && this._detectedTool === detectedTool) {
        this.resetDetectedToolAtShellPrompt();
      }
    } catch {
      // Process inspection is a best-effort fallback. Prompt OSC markers still
      // provide the ordinary shell-return signal on integrated shells.
    } finally {
      this._shellReturnProbeInFlight = false;
    }
  }

  /** Scan stripped PTY output for a tool's startup banner (see _detectActive). */
  private detectTool(chunk: string): void {
    if (this._detectedTool) return;
    if (!this._detectActive) return;

    // Extract ALL text: OSC content + visible text
    const allText: string[] = [];

    // Extract OSC payload text (titles etc.)
    let m: RegExpExecArray | null;
    const rawCandidate = this._detectRawTail + chunk;
    this._detectRawTail = rawCandidate.slice(-1024);
    // Match OMP's state title only inside OSC 0/2, never transcript prose.
    const ompTitle = /\x1b\][02];([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
    let hasOmpTitle = false;
    while ((m = ompTitle.exec(rawCandidate)) !== null) {
      if (OMP_TITLE_PATTERN.test(m[1])) hasOmpTitle = true;
    }
    OSC_PAYLOAD_RE.lastIndex = 0;
    while ((m = OSC_PAYLOAD_RE.exec(chunk)) !== null) {
      allText.push(m[1]);
    }

    // Strip ANSI/control to get visible text
    const stripped = chunk
      .replace(OSC_ANY_RE, '')
      .replace(CSI_RE, '')
      .replace(ESC_OTHER_RE, '')
      .replace(CONTROL_CHARS_RE, ' ');
    allText.push(stripped);

    // Keep a rolling window rather than giving up after a fixed amount of
    // output: a wrapper can sit in front of the tool for a long time, e.g.
    // AgentCruise on standby redraws its status line every second until a
    // remote `agentcruise ctl … start` launches the agent, with no Enter typed
    // in this terminal to re-arm the scan.
    this._detectBuf = (this._detectBuf + allText.join(' ')).slice(-DETECT_WINDOW_CHARS);

    for (const sig of TOOL_SIGNATURES) {
      if ((sig.tool === 'omp' && hasOmpTitle) || sig.pattern.test(this._detectBuf)) {
        if (this._detectedTool !== sig.tool) {
          this._detectedTool = sig.tool;
          this.startShellReturnProbe();
          this.emitEvent('tool:detect', {
            tool: sig.tool,
            displayName: sig.displayName,
          } satisfies ToolDetectData);
        }
        this._detectActive = false;
        return;
      }
    }
  }
}
