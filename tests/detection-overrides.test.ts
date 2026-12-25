import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteAdapter } from '../src/adapters/remote.js';
import { AgentStateDetector, BUILTIN_AGENT_MANIFESTS, DetectionRuleWatcher } from '../src/detection/index.js';

const RULE = '─'.repeat(40);
const rule = {
  id: 'new-wording', state: 'blocked', priority: 2000, region: { kind: 'whole_recent' },
  contains: ['shall we continue'], visibleBlocker: true,
};

describe('detection rule files', () => {
  let directory: string;
  let detector: AgentStateDetector;
  let watcher: DetectionRuleWatcher;
  const put = (name: string, value: unknown) => writeFileSync(join(directory, name), typeof value === 'string' ? value : JSON.stringify(value));
  const detect = (screen: string, agent = 'claude') => detector.detect(agent, { viewport: screen, recent: screen }).result;

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    directory = mkdtempSync(join(tmpdir(), 'swarmie-rules-'));
    detector = new AgentStateDetector();
    watcher = new DetectionRuleWatcher(directory, detector, BUILTIN_AGENT_MANIFESTS);
  });
  afterEach(() => { watcher.stop(); rmSync(directory, { recursive: true, force: true }); vi.restoreAllMocks(); });

  it('applies, updates and removes rules without a restart', () => {
    watcher.reload();
    expect(detect('Shall we continue?').state).toBe('unknown');
    put('claude.json', { agent: 'claude-code', rules: [rule] });
    watcher.reload();
    expect(detect('Shall we continue?')).toMatchObject({ state: 'blocked', matchedRuleId: 'new-wording', automationSafe: false });
    rmSync(join(directory, 'claude.json'));
    watcher.reload();
    expect(detect('Shall we continue?').state).toBe('unknown');
  });

  it('disables a built-in rule and adds a new agent', () => {
    const ready = [RULE, '❯ ', RULE].join('\n');
    expect(detect(ready).state).toBe('idle');
    put('a.json', { agent: 'claude', disable: ['ready-prompt-box'] });
    put('b.json', { agent: 'newbot', rules: [rule] });
    watcher.reload();
    expect(detect(ready).state).toBe('unknown');
    expect(detect('shall we continue', 'newbot').state).toBe('blocked');
  });

  it('skips broken files, says why, and keeps the rest', () => {
    put('1.json', '{ nope');
    put('2.json', { agent: 'claude', rules: [{ ...rule, automationSafe: true }] });
    put('3.json', { agent: 'claude', rules: [{ ...rule, contians: ['x'] }] });
    put('4.json', { agent: 'claude', rules: [{ ...rule, regex: ['('] }] });
    put('5.json', { agent: 'claude', rules: [{ ...rule, region: { kind: 'nowhere' } }] });
    put('6.json', { agent: 'claude', rules: [rule] });
    watcher.reload();
    const { files } = watcher.status;
    expect(files.map((file) => file.ok)).toEqual([false, false, false, false, false, true]);
    expect(files[1].error).toContain('automationSafe');
    expect(files[2].error).toContain('contians');
    expect(detect('shall we continue').state).toBe('blocked');
  });
});

describe('Claude rules added from live screens', () => {
  const detector = new AgentStateDetector();
  const detect = (lines: string[]) => {
    const recent = lines.join('\n');
    return detector.detect('claude', { viewport: recent, recent }).result;
  };
  const box = [RULE, '❯ ', RULE, '  ⏸ manual mode on · ? for shortcuts'];

  it('sees work in progress behind an empty composer', () => {
    expect(detect(['· Brewing… (4s · ↓ 81 tokens)', ...box])).toMatchObject({ state: 'working' });
    expect(detect([RULE, '❯ ', RULE, '  ⏸ manual mode on · esc to interrupt'])).toMatchObject({ state: 'working' });
    expect(detect(['✻ Waiting for 2 background agents to finish', '', ...box])).toMatchObject({ state: 'working', matchedRuleId: 'background-agents' });
    expect(detect(['✻ Worked for 3m · 1 MCP task still running', '', ...box])).toMatchObject({ state: 'working', matchedRuleId: 'background-mcp-task' });
  });

  it('stays idle after a turn and on prose about those screens', () => {
    expect(detect(['✻ Churned for 11s · done 11:36', '', ...box]).state).toBe('idle');
    expect(detect(['* Wait for the build…', '  Waiting for 2 background agents to finish', 'and then stop.', ...box]).state).toBe('idle');
  });

  it('reports dialogs that need the user', () => {
    expect(detect(['MCP server "github" requests your input', '', '  Token scope', '❯ Accept', '  Decline', '', 'Esc to cancel']))
      .toMatchObject({ state: 'blocked', matchedRuleId: 'mcp-elicitation', automationSafe: false });
  });

  it('reports an approval held back by a draft, even with long wrapped options', () => {
    const long = Array.from({ length: 30 }, (_, i) => `      wrapped ${i}`);
    expect(detect([
      ' Do you want to proceed?', '   1. Yes', '   2. Yes, and always allow', ...long, '   3. No', '',
      '  Send or clear your message to', '  answer · ctrl+s to stash', '', RULE, '❯ my draft', RULE, '  ⏸ manual mode on',
    ])).toMatchObject({ state: 'blocked', matchedRuleId: 'draft-held-approval', automationSafe: false });
  });
});

describe('Claude turn completion', () => {
  it('settles soon after the composer is ready, but not between steps', async () => {
    vi.useFakeTimers();
    const adapter = new RemoteAdapter({ sessionId: 'turn', toolArgs: [] }, {
      name: 'claude', displayName: 'Claude Code', icon: '', command: 'claude', supportsStructured: true,
    });
    const show = (line: string, footer = '? for shortcuts') => adapter.pushEvent({
      type: 'raw:output', sessionId: 'turn', timestamp: Date.now(),
      data: { data: Buffer.from(`\x1b[2J\x1b[H${[line, RULE, '❯ ', RULE, `  ⏸ manual mode on · ${footer}`].join('\r\n')}`).toString('base64') },
    });
    try {
      adapter.start();
      adapter.write('go\r');
      show('');
      await vi.advanceTimersByTimeAsync(8_000);
      expect(adapter.status).toBe('running'); // no work seen yet
      show('✻ Brewing… (4s · ↓ 81 tokens)', 'esc to interrupt');
      await vi.advanceTimersByTimeAsync(500);
      show('step');
      await vi.advanceTimersByTimeAsync(800);
      show('✻ Brewing… (6s · ↓ 90 tokens)', 'esc to interrupt');
      await vi.advanceTimersByTimeAsync(6_000);
      expect(adapter.status).toBe('running');
      show('✻ Brewed for 9s · done');
      await vi.advanceTimersByTimeAsync(8_000);
      expect(adapter.status).toBe('idle');
      for (const footer of ['? for shortcuts · 79% used', '? for shortcuts · 80% used', '? for shortcuts']) {
        show('✻ Brewed for 9s · done', footer);
        await vi.advanceTimersByTimeAsync(300);
        expect(adapter.status).toBe('idle');
      }
    } finally {
      adapter.emit('event', { type: 'session:end' });
      vi.useRealTimers();
    }
  });
});
