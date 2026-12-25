import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readClaudeComposer } from '../src/session/claude-draft.js';
import { RemoteAdapter } from '../src/adapters/remote.js';
import { Session } from '../src/session/session.js';

const RULE = '─'.repeat(60);
const box = (draft: string, footer = '  ⏸ manual mode on') => [RULE, `❯ ${draft}`, RULE, footer];
const card = (first = 'Yes') => [
  RULE, ' Bash command', '╌'.repeat(60), ' touch a', '╌'.repeat(60),
  ' Do you want to proceed?', `   1. ${first}`, '   2. Yes, and switch to auto mode', '   3. No', '',
];
const HINT = '  Send or clear your message to answer · ctrl+s to stash';
const blocked = (draft: string, footer?: string) => [...card(), HINT, '', ...box(draft, footer)];
const FOCUSED = [
  RULE, ' Bash command', ' touch a', ' Do you want to proceed?',
  ' ❯ 1. Yes', '   2. Yes, and switch to auto mode', '   3. No', '',
  ' tab to amend · esc to cancel',
];
const STASHED = '  ⏸ manual mode on · esc to interrupt      draft stashed';

describe('readClaudeComposer', () => {
  it('sees an approval blocked by a draft, including a wrapped hint and multi-line draft', () => {
    expect(readClaudeComposer(blocked('项目是怎么回事?').join('\n')))
      .toEqual({ draft: '项目是怎么回事?', stashed: false, blocksApproval: true });
    const narrow = [
      ...card(), '  Send or clear your message to', '  answer · ctrl+s to stash',
      RULE, '❯ line one', '  > line two', RULE, '  ⏸ manual mode on',
    ];
    expect(readClaudeComposer(narrow.join('\n'))).toMatchObject({ blocksApproval: true });
  });

  it('does not treat other cards or plain composers as a blocked approval', () => {
    const other = [...card('Use Postgres'), HINT, ...box('draft')];
    expect(readClaudeComposer(other.join('\n'))).toMatchObject({ blocksApproval: false });
    expect(readClaudeComposer(['done', ...box('draft')].join('\n'))).toMatchObject({ blocksApproval: false });
    expect(readClaudeComposer(FOCUSED.join('\n'))).toBeNull();
  });
});

describe('auto-approve with an unsent draft', () => {
  let session: Session;
  let show: (lines: string[]) => void;
  let keys: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    const adapter = new RemoteAdapter({ sessionId: 'draft', toolArgs: [] }, {
      name: 'claude', displayName: 'Claude Code', icon: '', command: 'claude', supportsStructured: true,
    });
    session = new Session('draft', 'draft', adapter);
    keys = [];
    adapter.onWrite = (data) => { keys.push(data); };
    session.start();
    session.setSettings({ autoApprove: true });
    show = (lines) => adapter.pushEvent({
      type: 'raw:output', sessionId: 'draft', timestamp: Date.now(),
      data: { data: Buffer.from(`\x1b[2J\x1b[H${lines.join('\r\n')}`).toString('base64') },
    });
  });
  afterEach(() => { session.kill(); vi.useRealTimers(); });

  it('stashes the draft, approves, and restores the draft', async () => {
    show(blocked('my draft'));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(keys).toEqual(['\x13']);
    show(FOCUSED);
    await vi.advanceTimersByTimeAsync(1_400);
    expect(keys).toEqual(['\x13', '\r']);
    show(['working', ...box('', STASHED)]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(keys).toEqual(['\x13', '\r', '\x13']);
    show(['working', ...box('my draft')]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(keys).toHaveLength(3);
  });

  it('waits while the user is still typing', async () => {
    for (const draft of ['a', 'ab', 'abc', 'abcd']) {
      show(blocked(draft));
      await vi.advanceTimersByTimeAsync(1_500);
    }
    expect(keys).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(keys).toEqual(['\x13']);
  });

  it('never overwrites a draft that is already stashed', async () => {
    show(blocked('second draft', STASHED));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(keys).toEqual([]);
  });

  it('holds the restore while something new is being written', async () => {
    show(blocked('first'));
    await vi.advanceTimersByTimeAsync(3_000);
    show(['working', ...box('second', STASHED)]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(keys).toEqual(['\x13']);
    show(['working', ...box('', STASHED)]);
    await vi.advanceTimersByTimeAsync(500);
    expect(keys).toEqual(['\x13', '\x13']);
  });

  it('still restores the draft when auto-approve is switched off in between', async () => {
    show(blocked('my draft'));
    await vi.advanceTimersByTimeAsync(3_000);
    session.setSettings({ autoApprove: false });
    show(FOCUSED);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(keys).toEqual(['\x13']);
    show(['working', ...box('', STASHED)]);
    await vi.advanceTimersByTimeAsync(500);
    expect(keys).toEqual(['\x13', '\x13']);
  });
});
