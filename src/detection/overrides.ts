import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { compileManifest } from './manifest.js';
import type { AgentStateDetector } from './engine.js';
import type { AgentStateManifest, AgentStateRule } from './types.js';

/**
 * Detection rules that can change while swarmie runs.
 *
 * Agent CLIs reword their screens between releases. Each `*.json` file in the
 * rules directory adds to or replaces parts of one built-in manifest:
 *
 *   { "agent": "claude", "disable": ["rule-id"], "rules": [ { ... } ] }
 *
 * A rule whose id matches a built-in rule replaces it. An agent without a
 * built-in manifest gets a new one. Rules here can never be `automationSafe`:
 * that flag lets auto-approve press Enter, and any process running as this
 * user, including the agents themselves, can write to this directory.
 */
interface RuleFile {
  agent: string;
  aliases?: string[];
  disable?: string[];
  rules?: AgentStateRule[];
}

export interface RuleFileStatus {
  file: string;
  agent?: string;
  ok: boolean;
  error?: string;
}

const MAX_FILE_BYTES = 256 * 1024;
const POLL_MS = 2_000;
const STATES = new Set(['unknown', 'idle', 'working', 'blocked']);
const COUNTED_REGIONS = new Set(['bottom_lines', 'bottom_non_empty_lines', 'top_non_empty_lines']);
const REGIONS = new Set([
  ...COUNTED_REGIONS, 'whole_recent', 'viewport', 'after_last_horizontal_rule', 'after_last_prompt_marker',
  'prompt_box_body', 'above_prompt_box', 'numbered_prompt_card', 'osc_title', 'osc_progress',
]);
const TEXT_MATCHERS = ['contains', 'regex', 'lineRegex'];
const GROUP_MATCHERS = ['all', 'any', 'not'];
const FLAGS = ['visibleIdle', 'visibleWorking', 'visibleBlocker', 'skipStateUpdate'];

function record(value: unknown, path: string, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${path}: expected an object`);
  // A misspelled key would otherwise be a rule that silently matches too much.
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown) throw new Error(`${path}: unsupported key "${unknown}"`);
  return value as Record<string, unknown>;
}

function strings(value: unknown, path: string): void {
  if (value !== undefined && !(Array.isArray(value) && value.every((item) => typeof item === 'string'))) {
    throw new Error(`${path}: expected a list of strings`);
  }
}

function checkMatchers(group: Record<string, unknown>, path: string, depth = 0): void {
  if (depth > 8) throw new Error(`${path}: nested too deeply`);
  for (const key of TEXT_MATCHERS) strings(group[key], `${path}.${key}`);
  for (const key of GROUP_MATCHERS) {
    const children = group[key];
    if (children === undefined) continue;
    if (!Array.isArray(children)) throw new Error(`${path}.${key}: expected a list`);
    children.forEach((child, i) => {
      const childPath = `${path}.${key}[${i}]`;
      checkMatchers(record(child, childPath, [...TEXT_MATCHERS, ...GROUP_MATCHERS]), childPath, depth + 1);
    });
  }
}

export function parseRuleFile(text: string): RuleFile {
  const file = record(JSON.parse(text), 'file', ['agent', 'aliases', 'disable', 'rules']);
  if (typeof file.agent !== 'string' || !file.agent.trim()) throw new Error('agent: expected a name');
  strings(file.aliases, 'aliases');
  strings(file.disable, 'disable');
  if (file.rules !== undefined && !Array.isArray(file.rules)) throw new Error('rules: expected a list');
  ((file.rules ?? []) as unknown[]).forEach((value, i) => {
    const path = `rules[${i}]`;
    if (value && typeof value === 'object' && 'automationSafe' in value) {
      throw new Error(`${path}: automationSafe is reserved for built-in rules`);
    }
    const rule = record(value, path, ['id', 'state', 'priority', 'region', ...FLAGS, ...TEXT_MATCHERS, ...GROUP_MATCHERS]);
    if (typeof rule.id !== 'string') throw new Error(`${path}.id: expected a string`);
    if (!STATES.has(rule.state as string)) throw new Error(`${path}.state: expected one of ${[...STATES].join(', ')}`);
    if (typeof rule.priority !== 'number') throw new Error(`${path}.priority: expected a number`);
    const region = record(rule.region, `${path}.region`, ['kind', 'count']);
    if (!REGIONS.has(region.kind as string)) throw new Error(`${path}.region.kind: unknown region`);
    if (COUNTED_REGIONS.has(region.kind as string) !== (region.count !== undefined)) {
      throw new Error(`${path}.region.count: only for, and required by, ${[...COUNTED_REGIONS].join(', ')}`);
    }
    for (const flag of FLAGS) {
      if (rule[flag] !== undefined && typeof rule[flag] !== 'boolean') throw new Error(`${path}.${flag}: expected true or false`);
    }
    checkMatchers(rule, path);
  });
  return file as unknown as RuleFile;
}

function applyRuleFile(manifests: AgentStateManifest[], file: RuleFile): AgentStateManifest[] {
  const agent = file.agent.toLowerCase();
  const base = manifests.find((manifest) => [manifest.id, ...(manifest.aliases ?? [])]
    .some((name) => name.toLowerCase() === agent));
  const rules = [...(base?.rules ?? [])];
  for (const id of file.disable ?? []) {
    const index = rules.findIndex((rule) => rule.id === id);
    if (index < 0) throw new Error(`disable: no rule "${id}" for ${file.agent}`);
    rules.splice(index, 1);
  }
  for (const rule of file.rules ?? []) {
    const index = rules.findIndex((existing) => existing.id === rule.id);
    if (index < 0) rules.push(rule);
    else rules[index] = rule;
  }
  const next: AgentStateManifest = {
    ...(base ?? { id: agent, version: 1 }),
    aliases: [...new Set([...(base?.aliases ?? []), ...(file.aliases ?? [])])],
    rules,
  };
  compileManifest(next); // Reports bad regexes against this file.
  return base ? manifests.map((manifest) => (manifest === base ? next : manifest)) : [...manifests, next];
}

export class DetectionRuleWatcher {
  private signature = '';
  private timer: ReturnType<typeof setInterval> | null = null;
  private files: RuleFileStatus[] = [];

  constructor(
    readonly directory: string,
    private readonly detector: AgentStateDetector,
    private readonly builtin: AgentStateManifest[],
  ) {}

  /** Polls instead of fs.watch, which misses changes on NFS home directories. */
  start(): void {
    this.reload();
    this.timer ??= setInterval(() => this.reload(), POLL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  get status(): { directory: string; files: RuleFileStatus[] } {
    return { directory: this.directory, files: this.files };
  }

  /** A broken file is reported and skipped; the others still apply. */
  reload(): void {
    let names: string[];
    try {
      names = readdirSync(this.directory).filter((name) => name.endsWith('.json')).sort();
    } catch {
      names = [];
    }
    const signature = names.map((name) => {
      try {
        const stat = statSync(join(this.directory, name));
        return `${name}:${stat.size}:${stat.mtimeMs}:${stat.ino}`;
      } catch {
        return `${name}:gone`;
      }
    }).join('|');
    if (signature === this.signature) return;
    this.signature = signature;

    let manifests = this.builtin;
    this.files = names.map((name): RuleFileStatus => {
      try {
        const path = join(this.directory, name);
        if (statSync(path).size > MAX_FILE_BYTES) throw new Error('file is too large');
        const file = parseRuleFile(readFileSync(path, 'utf8'));
        const next = applyRuleFile(manifests, file);
        this.detector.setManifests(next);
        manifests = next;
        return { file: name, agent: file.agent, ok: true };
      } catch (error) {
        return { file: name, ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    });
    this.detector.setManifests(manifests);
    for (const file of this.files) {
      console.error(file.ok
        ? `[swarmie] Loaded detection rules ${file.file} (${file.agent})`
        : `[swarmie] Ignored detection rules ${file.file}: ${file.error}`);
    }
  }
}
