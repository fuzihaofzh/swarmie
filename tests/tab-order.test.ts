import { expect, it } from 'vitest';
import type { DockviewApi } from 'dockview';
import type { SessionSummary } from '../src/web/hooks/useSessions';
import { applyTabOrders, orderedTabs } from '../src/web/syncedTabs';
import { isWSMessage } from '../src/server/ws-validation';

const sessions = ['a', 'b', 'c', 'd', 'remote'].map((id) => ({
  id, serverUrl: id === 'remote' ? 'other' : '',
})) as SessionSummary[];

it('keeps other servers and transient tabs in place and ignores unknown ids', () => {
  expect(orderedTabs(['a', 'remote', 'new', 'b'], sessions, {
    '': ['remote', 'missing', 'b', 'a'],
  })).toEqual(['b', 'remote', 'new', 'a']);
});

it('reorders each split without moving its selected terminal', () => {
  const group = (ids: string[], active: string) => {
    const panels = ids.map((id) => ({ id }));
    return { panels, activePanel: panels.find((p) => p.id === active) };
  };
  const groups = [group(['a', 'b', 'c'], 'b'), group(['d'], 'd')];
  const api = {
    groups,
    getPanel(id: string) {
      const { panels, activePanel } = groups.find((g) => g.panels.some((p) => p.id === id))!;
      return { api: { moveTo({ index, skipSetActive }: { index: number; skipSetActive: boolean }) {
        expect(skipSetActive).toBe(true);
        expect(id).not.toBe(activePanel?.id);
        const [panel] = panels.splice(panels.findIndex((p) => p.id === id), 1);
        panels.splice(index, 0, panel);
      } } };
    },
  } as unknown as DockviewApi;
  for (const ids of [['b', 'c', 'a'], ['a', 'c', 'b'], ['c', 'b', 'a']]) {
    applyTabOrders(api, sessions, { '': ['d', ...ids] });
    expect(groups.map((g) => g.panels.map((p) => p.id))).toEqual([ids, ['d']]);
  }
});

it('rejects malformed order messages', () => {
  for (const ids of [['a', 'a'], ['', 'a'], [1, 'b'], null]) {
    expect(isWSMessage({ type: 'set:tabOrder', ids })).toBe(false);
  }
});
