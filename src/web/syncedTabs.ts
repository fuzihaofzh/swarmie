import type { DockviewApi } from 'dockview';
import { mergeTabOrder } from '../tabOrder';
import type { SessionSummary } from './hooks/useSessions';

export function orderedTabs(ids: string[], sessions: SessionSummary[], orders: Record<string, string[]>) {
  const owners = new Map(sessions.map((s) => [s.id, s.serverUrl]));
  for (const [url, order] of Object.entries(orders)) {
    ids = mergeTabOrder(ids, order.filter((id) => owners.get(id) === url));
  }
  return ids;
}

export function applyTabOrders(api: DockviewApi, sessions: SessionSummary[], orders: Record<string, string[]>) {
  for (const group of api.groups) {
    const ids = orderedTabs(group.panels.map((p) => p.id), sessions, orders);
    // Fill from both ends toward the selected tab. Moving that tab directly
    // would temporarily activate another terminal, even with skipSetActive.
    const active = group.activePanel;
    const pivot = active ? ids.indexOf(active.id) : ids.length;
    const place = (index: number) => {
      if (group.panels[index].id !== ids[index]) {
        api.getPanel(ids[index])?.api.moveTo({ index, skipSetActive: true });
      }
    };
    for (let i = 0; i < pivot; i++) place(i);
    for (let i = ids.length - 1; i > pivot; i--) place(i);
  }
}
