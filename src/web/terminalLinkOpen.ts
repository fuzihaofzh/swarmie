/**
 * Opening side of terminal link support. URLs go to a new browser tab; file
 * paths are handed to the swarmie server, which opens them with the OS default
 * application (`open` / `xdg-open` / `explorer`) — the same thing iTerm does
 * for Cmd+click. Relative paths resolve against the session's current cwd.
 */

import { useSessionStore } from './hooks/useSessions';
import { useServerStore } from './hooks/useServers';
import { detectTerminalLinks, type TerminalLinkMatch } from './terminalLinks';

async function openFile(link: TerminalLinkMatch, sessionId?: string): Promise<void> {
  const session = sessionId
    ? useSessionStore.getState().sessions.find((candidate) => candidate.id === sessionId)
    : undefined;
  const serverUrl = session?.serverUrl ?? '';
  const token = serverUrl ? useServerStore.getState().getToken(serverUrl) : undefined;

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  let response: Response;
  try {
    response = await fetch(`${serverUrl}/api/open-file`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: link.path, cwd: session?.cwd }),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot reach ${serverUrl || 'the server'}: ${detail}`);
  }

  if (!response.ok) {
    let detail = '';
    try {
      const body = await response.json() as { error?: unknown };
      if (typeof body.error === 'string') detail = body.error;
    } catch {
      // Keep the status-based fallback.
    }
    throw new Error(detail || `Failed to open ${link.path} (${response.status})`);
  }
}

export async function openTerminalLink(link: TerminalLinkMatch, sessionId?: string): Promise<void> {
  if (link.kind === 'url') {
    // `noopener` makes window.open return null even on success, so the return
    // value is intentionally not treated as a popup-blocked signal.
    window.open(link.url, '_blank', 'noopener,noreferrer');
    return;
  }
  await openFile(link, sessionId);
}

/** Open an OSC 8 hyperlink target (the URI text xterm hands to linkHandler). */
export async function openTerminalUri(uri: string, sessionId?: string): Promise<void> {
  const trimmed = uri.trim();
  if (!trimmed) return;

  const detected = detectTerminalLinks(trimmed)
    .find((link) => link.start === 0 && link.end === trimmed.length);
  if (detected) {
    await openTerminalLink(detected, sessionId);
    return;
  }

  // OSC 8 producers sometimes emit a bare relative path instead of a URL.
  if (!/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    await openTerminalLink({
      kind: 'file',
      text: trimmed,
      path: trimmed,
      url: '',
      start: 0,
      end: trimmed.length,
    }, sessionId);
    return;
  }

  throw new Error(`Unsupported link: ${trimmed}`);
}
