import { shellBasename } from '../cli/shell.js';

const AGENTS = new Set(['claude', 'codex', 'gemini', 'omp']);
// Busy spinners and brand marks that agents prepend, e.g. "⠋ Fix login" or "π ⠋ Fix bug".
const MARK_RE = /^(?:[\u2800-\u28ff\u25d0-\u25d3✳✶✻✽✢·*π◇✦✋]\s*)+/u;
const GENERIC_TITLES = new Set([
  'claude', 'claude code', 'codex', 'openai codex', 'gemini', 'gemini cli', 'omp', 'oh my pi', 'pi', 'ready', 'working',
]);

export function isAgentTool(name: string): boolean {
  return AGENTS.has(name.toLowerCase());
}

/**
 * What an agent says it is working on, from the terminal title it sets.
 * Returns '' when the title carries nothing the list does not already show.
 */
export function agentTaskTitle(tool: string, oscTitle: string, cwd: string): string {
  if (!isAgentTool(tool)) return '';
  // eslint-disable-next-line no-control-regex
  const title = oscTitle.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(MARK_RE, '').replace(/\s+/g, ' ').trim();
  const lower = title.toLowerCase();
  if (!title || GENERIC_TITLES.has(lower) || lower === shellBasename(cwd)) return '';
  // Left behind by the shell: a path, "user@host:path", or the launch command.
  if (/^[~/]/.test(title) || /^[^\s:]+:\s?[~/]\S*$/.test(title) || /^(?:claude|codex|gemini|omp)\s+-/.test(lower)) return '';
  return title.length > 160 ? `${title.slice(0, 159)}…` : title;
}
