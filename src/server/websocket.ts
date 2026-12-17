import type { FastifyInstance } from 'fastify';
import type { WebSocket } from '@fastify/websocket';
import type { SessionManager } from '../session/manager.js';
import type { NormalizedEvent, RawOutputData } from '../adapters/types.js';
import type { SessionSummary } from '../session/types.js';
import { RemoteAdapter, getRemoteAdapter } from '../adapters/remote.js';
import type { BaseAdapter } from '../adapters/base.js';
import { logObservabilityEvent, resolveRequestId } from './observability.js';
import { decodeImage, IMAGE_EXTENSIONS, syncClipboardImageToRemote } from './clipboard.js';
import { parseSshCommand, uploadImageOverSsh } from './ssh-paste.js';
import * as PROF from './profile.js';
import type { AuthHandle } from './auth.js';
import { isWSMessage, type WSMessage } from './ws-validation.js';

/**
 * hrtime of the most recent keystroke per session. Profiling only — lets
 * flushRawPending report how long a keystroke took to turn into an echo frame,
 * measured entirely server-side (no client clock involved).
 */
const lastInputAtNs = new Map<string, bigint>();

const BROWSER_MESSAGE_TYPES = new Set([
  'subscribe',
  'subscribe:all',
  'unsubscribe',
  'input',
  'resize',
  'redraw',
  'history:load',
  'clipboard:image',
  'set:autoApprove',
  'set:autoCompact',
  'set:repeat',
  'set:tags',
  'set:tabOrder',
  'set:autoCompactMinutes',
  'mark:seen',
  'claim:size',
]);

/** Tracks a CLI client connected via WebSocket for remote session registration */
interface RemoteCLIClient {
  ws: WebSocket;
  sessionId: string;
}

export interface WebSocketHandle {
  broadcastShutdown: () => void;
  stop: () => void;
  /** Register the owning CLI terminal's size as a virtual client for MIN calculation */
  setCliSize: (sessionId: string, cols: number, rows: number) => void;
  /** Drop the CLI's contribution for a session (e.g., when the session ends) */
  dropCliSize: (sessionId: string) => void;
}

/** Sentinel key for the local CLI terminal's reported size in clientSizes. */
const CLI_SIZE_KEY: unique symbol = Symbol('cli-size');

const RAW_RESYNC_TAIL_BYTES = 256 * 1024;
// Reset before the resync tail. It must clear the dangling escape state left by
// cutting the stream mid-sequence, but must NOT clear content — neither the
// scrollback NOR the visible screen:
//   - RIS (`\x1bc`) wiped the whole buffer incl. scrollback → all history gone
//     on every resync over a slow/remote link ("codex -p hpc flooded, earlier
//     output vanished").
//   - Adding `\x1b[2J` (erase display) fixed scrollback but still blanked the
//     VISIBLE screen. codex/Claude Code redraw incrementally — after an erase
//     they only repaint the bits that change next (the ticking "Working…"
//     line), leaving the rest of the screen empty until a full redraw. That was
//     the "codex TUI sometimes goes blank" bug.
// So: soft reset only. `\x1b[!p` (DECSTR) resets scroll region, origin mode,
// charset, saved cursor and attributes WITHOUT erasing the screen, moving the
// cursor, or touching any buffer; `\x1b[0m` explicitly drops dangling SGR. The
// stale visible screen stays put and the tail's own cursor-addressed redraws
// paint over it — briefly stale beats blank, and codex's next frame (or a tab-
// focus SIGWINCH) fully repaints. Only the dropped middle gap is lost.
const TERMINAL_RESET = '\x1b[!p\x1b[0m';
const RAW_RESYNC_FRAME_TYPE = 0x02;

// A resync payload has terminal-control bytes before the raw tail. Carry the
// raw start explicitly so the browser does not count that reset prefix as
// session history or append a post-backpressure gap as if it were contiguous.
const encodeRawResyncFrame = (
  sessionId: string,
  payload: Buffer,
  rawStartOffset: number,
  offsetEnd: number,
): Buffer => {
  const sid = Buffer.from(sessionId, 'utf8');
  const header = Buffer.allocUnsafe(2 + sid.length + 16);
  header[0] = RAW_RESYNC_FRAME_TYPE;
  header[1] = sid.length;
  sid.copy(header, 2);
  header.writeDoubleLE(rawStartOffset, 2 + sid.length);
  header.writeDoubleLE(offsetEnd, 2 + sid.length + 8);
  return Buffer.concat([header, payload]);
};

/** Reset + latest raw tail, framed for a terminal socket (type 0x02). */
function buildRawResyncFrame(
  session: NonNullable<ReturnType<SessionManager['getSession']>>,
  sessionId: string,
): { frame: Buffer; payload: Buffer; offsetEnd: number } {
  const tail = session.getRawResyncTail(RAW_RESYNC_TAIL_BYTES);
  const rawTail = Buffer.from(tail.data, 'base64');
  const payload = Buffer.concat([Buffer.from(TERMINAL_RESET), rawTail]);
  const frame = encodeRawResyncFrame(
    sessionId,
    payload,
    Math.max(0, tail.offsetEnd - rawTail.length),
    tail.offsetEnd,
  );
  return { frame, payload, offsetEnd: tail.offsetEnd };
}

// Repaint of the visible screen from the server's headless mirror, sent right
// after every resync tail (type 0x03: [type][sidLen][sid][bytes], no offsets —
// it is a view of the present, not part of the byte history, so the browser
// renders it without caching). A tail that begins mid-stream leaves TUIs that
// only redraw changed cells (codex/Claude Code, and AgentCruise wrapping them)
// stale or garbled, and the tab-focus "redraw" cannot fix that: a resize to the
// same size sends no SIGWINCH, and wrappers ignore same-size resizes anyway.
const SCREEN_REPAINT_FRAME_TYPE = 0x03;

function buildScreenRepaintFrame(
  session: NonNullable<ReturnType<SessionManager['getSession']>>,
  sessionId: string,
): Buffer | null {
  const repaint = session.getScreenRepaint();
  if (!repaint) return null;
  const sid = Buffer.from(sessionId, 'utf8');
  const header = Buffer.allocUnsafe(2 + sid.length);
  header[0] = SCREEN_REPAINT_FRAME_TYPE;
  header[1] = sid.length;
  sid.copy(header, 2);
  return Buffer.concat([header, Buffer.from(repaint, 'utf8')]);
}

export function setupWebSocket(app: FastifyInstance, manager: SessionManager, auth: AuthHandle): WebSocketHandle {
  const clients = new Set<WebSocket>();
  const dashboardClients = new Set<WebSocket>();
  const subscriptions = new Map<WebSocket, Set<string>>(); // ws -> set of sessionIds
  const socketRequestIds = new Map<WebSocket, string>();
  const terminalSockets = new WeakSet<WebSocket>();
  // Per-(client, sessionId) reported viewport size. Clients are WebSockets,
  // plus a single CLI_SIZE_KEY entry for the owning local terminal (if any).
  // A PTY has exactly one grid, so browsers follow the viewer that was used
  // most recently (tmux `window-size latest`): the phone gets phone size while
  // someone types on it, the desktop gets desktop size once it is used again,
  // and the idle viewer scales the shared grid to fit. `claimedAt` records that
  // last use. CLI terminals cannot rescale, so they stay a hard MIN cap.
  const clientSizes = new Map<WebSocket | typeof CLI_SIZE_KEY, Map<string, { cols: number; rows: number; claimedAt: number }>>();
  // Sockets of remote CLIs reporting their owning terminal via `cli:size`.
  const cliSizeSockets = new WeakSet<WebSocket>();
  let claimSeq = 0;
  // Last applied PTY size per session — used to dedup so we don't fire
  // SIGWINCH (which makes ink-based apps redraw) when nothing changed.
  const appliedSize = new Map<string, { cols: number; rows: number }>();
  // Pending resize timers per session. iOS Safari's URL bar hide/show makes
  // visualViewport.height oscillate; without debouncing, every oscillation
  // hits the PTY and ink redraws half-finish, leaving the screen garbled.
  const resizeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const RESIZE_DEBOUNCE_MS = 250;
  // When a browser viewer goes away (page reload, tab switch, socket drop) the
  // grid would fall back to the remaining viewers / CLI size at once, and the
  // same browser usually comes right back with its old size. That round trip
  // resized the PTY twice within ~1-2s: every resize redraws the TUI, and a
  // terminal resets its scroll region on each one, so a wrapper pinning a
  // status line (AgentCruise) could lose it and the agent's screen drifted by
  // a row. Wait this long before acting on a departure; a returning viewer's
  // own resize cancels it.
  const VIEWER_LEFT_GRACE_MS = 3000;
  // Last time we received any frame (message or pong) from this socket.
  // Mobile browsers commonly suspend JS in the background and leave the WS
  // half-open; without this server-side liveness probe a backgrounded mobile
  // would keep its (small) reported size pinned in clientSizes forever.
  const lastSeen = new Map<WebSocket, number>();
  const STALE_MS = 30_000;

  /** Remote CLI clients indexed by sessionId */
  const remoteClients = new Map<string, RemoteCLIClient>();

  const isCliSizeKey = (key: WebSocket | typeof CLI_SIZE_KEY): boolean =>
    key === CLI_SIZE_KEY || cliSizeSockets.has(key);

  /** The browser viewer whose size currently drives the session's PTY. */
  function sizeOwner(sessionId: string): WebSocket | undefined {
    let owner: WebSocket | undefined;
    let ownerClaim = -Infinity;
    for (const [key, perSession] of clientSizes) {
      if (isCliSizeKey(key)) continue;
      const entry = perSession.get(sessionId);
      if (entry && entry.claimedAt > ownerClaim) {
        owner = key as WebSocket;
        ownerClaim = entry.claimedAt;
      }
    }
    return owner;
  }

  function applyMinSizeForSession(sessionId: string, delayMs = RESIZE_DEBOUNCE_MS): void {
    let minCols = Infinity;
    let minRows = Infinity;
    const owner = sizeOwner(sessionId);
    for (const [key, perSession] of clientSizes) {
      if (!isCliSizeKey(key) && key !== owner) continue;
      const entry = perSession.get(sessionId);
      if (!entry) continue;
      if (entry.cols < minCols) minCols = entry.cols;
      if (entry.rows < minRows) minRows = entry.rows;
    }
    const pending = resizeTimers.get(sessionId);
    if (pending) clearTimeout(pending);
    resizeTimers.delete(sessionId);
    if (!Number.isFinite(minCols) || !Number.isFinite(minRows)) return;
    resizeTimers.set(sessionId, setTimeout(() => {
      resizeTimers.delete(sessionId);
      const applied = appliedSize.get(sessionId);
      if (applied?.cols === minCols && applied.rows === minRows) return;
      appliedSize.set(sessionId, { cols: minCols, rows: minRows });
      // Announce the grid before the PTY can emit its resize redraw. Every
      // viewer must parse cursor positions and wrapping using this same grid.
      for (const [socket, subs] of subscriptions) {
        if (subs.has(sessionId)) send(socket, { type: 'terminal:size', sessionId, cols: minCols, rows: minRows });
      }
      manager.getSession(sessionId)?.resize(minCols, minRows);
    }, delayMs));
  }

  function recordClientSize(key: WebSocket | typeof CLI_SIZE_KEY, sessionId: string, cols: number, rows: number): void {
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 1 || cols > 1000 || rows > 1000) return;
    let perSession = clientSizes.get(key);
    if (!perSession) {
      perSession = new Map();
      clientSizes.set(key, perSession);
    }
    // A viewer that newly (re)joins a session — tab switched to, phone woken
    // up — is being used, so it claims the grid. Later resizes from the same
    // viewer (iOS URL bar, window drag) keep its place in line.
    const claimedAt = perSession.get(sessionId)?.claimedAt ?? ++claimSeq;
    perSession.set(sessionId, { cols, rows, claimedAt });
    applyMinSizeForSession(sessionId);
  }

  /** Input or a pointer/focus on this viewer makes it drive the PTY size. */
  function claimSize(socket: WebSocket, sessionId: string): void {
    const entry = clientSizes.get(socket)?.get(sessionId);
    if (!entry) return;
    const owned = sizeOwner(sessionId) === socket;
    entry.claimedAt = ++claimSeq;
    if (!owned) applyMinSizeForSession(sessionId);
  }

  function dropSessionSize(socket: WebSocket, sessionId: string): void {
    const sizes = clientSizes.get(socket);
    if (!sizes?.delete(sessionId)) return;
    if (sizes.size === 0) clientSizes.delete(socket);
    applyMinSizeForSession(sessionId, isCliSizeKey(socket) ? RESIZE_DEBOUNCE_MS : VIEWER_LEFT_GRACE_MS);
  }

  function dropClientSizes(key: WebSocket | typeof CLI_SIZE_KEY): void {
    const perSession = clientSizes.get(key);
    if (!perSession) return;
    const affected = [...perSession.keys()];
    clientSizes.delete(key);
    // Recompute MIN with this client removed. If it was the only contributor,
    // we leave the PTY at its last size (no clients = no resize).
    const delayMs = isCliSizeKey(key) ? RESIZE_DEBOUNCE_MS : VIEWER_LEFT_GRACE_MS;
    for (const sessionId of affected) {
      applyMinSizeForSession(sessionId, delayMs);
    }
  }

  function setCliSize(sessionId: string, cols: number, rows: number): void {
    recordClientSize(CLI_SIZE_KEY, sessionId, cols, rows);
  }

  function dropCliSize(sessionId: string): void {
    const perSession = clientSizes.get(CLI_SIZE_KEY);
    if (!perSession) return;
    if (!perSession.delete(sessionId)) return;
    if (perSession.size === 0) clientSizes.delete(CLI_SIZE_KEY);
    applyMinSizeForSession(sessionId);
  }

  // Periodic liveness check: reap sockets that haven't sent an *application*
  // message in STALE_MS. We don't ping at the WS protocol level — iOS Safari
  // auto-pongs from the network stack even while JS is suspended, which would
  // mask a backgrounded mobile and keep its size pinned in clientSizes. The
  // browser-side `pingTimer` (15s) supplies the heartbeat we look for.
  const livenessTimer = setInterval(() => {
    const now = Date.now();
    for (const ws of clients) {
      const seen = lastSeen.get(ws) ?? now;
      if (now - seen > STALE_MS) {
        try { ws.terminate(); } catch { /* ignore */ }
      }
    }
  }, 10_000);

  // Event-loop lag sampler. A setInterval that fires late means the loop was
  // blocked by synchronous work (huge JSON.stringify, history snapshot, etc.).
  // We keep the peak so a single debug snapshot reveals a stall that already
  // happened — if maxEventLoopLagMs is in the hundreds, the freeze is the
  // server blocking, not the network or the browser.
  const LAG_SAMPLE_MS = 1000;
  let eventLoopLagMs = 0;
  let maxEventLoopLagMs = 0;
  let lastLagTick = Date.now();
  const lagTimer = setInterval(() => {
    const now = Date.now();
    eventLoopLagMs = Math.max(0, now - lastLagTick - LAG_SAMPLE_MS);
    if (eventLoopLagMs > maxEventLoopLagMs) maxEventLoopLagMs = eventLoopLagMs;
    lastLagTick = now;
  }, LAG_SAMPLE_MS);

  app.get('/ws', { websocket: true }, (socket, request) => {
    if (!auth.bindSocket(request, socket)) return;
    const requestId = resolveRequestId(request);
    clients.add(socket);
    subscriptions.set(socket, new Set());
    socketRequestIds.set(socket, requestId);
    lastSeen.set(socket, Date.now());
    const isTerminalSocket = request.url.includes('terminal=1');
    const clientIsLoopback = isLoopbackAddress(request.ip);
    if (isTerminalSocket) terminalSockets.add(socket);
    logObservabilityEvent('ws.connect', {
      requestId,
      sessionId: null,
      errorCode: null,
      details: {
        path: request.url,
      },
    });

    // Don't send session list yet — if this is a CLI remote client,
    // it will send a 'register' message. If it's a browser, it will
    // get the list immediately (browser clients don't send 'register').
    // We send it on first non-register message or after a short delay.
    let sentSessionList = false;
    const ensureSessionList = () => {
      if (isTerminalSocket) return;
      if (!sentSessionList) {
        sentSessionList = true;
        dashboardClients.add(socket);
        const sessionList: SessionSummary[] = manager.getSessionSummaries();
        send(socket, { type: 'session:list', sessions: sessionList, tabOrder: manager.getTabOrder() });
      }
    };

    // Send session list immediately for browser clients.
    // CLI clients will send 'register' first, so we use a microtask delay.
    const listTimer = isTerminalSocket ? undefined : setTimeout(ensureSessionList, 50);

    const handleIncomingMessage = (raw: Buffer | string) => {
      if (!auth.isAuthorized(request)) {
        socket.close(4001, 'Authentication expired; sign in again');
        return;
      }
      lastSeen.set(socket, Date.now());
      const socketRequestId = socketRequestIds.get(socket) ?? requestId;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw.toString()) as unknown;
      } catch {
        logObservabilityEvent('ws.invalid_message', {
          level: 'warn',
          requestId: socketRequestId,
          sessionId: null,
          errorCode: 'WS_INVALID_MESSAGE',
          details: { reason: 'json_parse_failed' },
        });
        return;
      }

      if (!isWSMessage(parsed)) {
        logObservabilityEvent('ws.invalid_message', {
          level: 'warn',
          requestId: socketRequestId,
          sessionId: null,
          errorCode: 'WS_INVALID_MESSAGE',
          details: { reason: 'invalid_shape' },
        });
        return;
      }

      const msg = parsed;

      // Handle CLI remote registration
      if (msg.type === 'register') {
        if (listTimer) clearTimeout(listTimer);
        sentSessionList = true; // CLI clients don't need the session list
        handleRemoteRegister(socket, msg, manager, remoteClients);
        return;
      }
      if (msg.type === 'event') {
        handleRemoteEvent(msg, manager, remoteClients);
        return;
      }
      if (msg.type === 'unregister') {
        // CLI client gracefully disconnecting — don't mark as disconnected
        const sessionId = msg.sessionId as string;
        remoteClients.delete(sessionId);
        return;
      }
      if (msg.type === 'cli:size') {
        // Remote CLI reporting its owning terminal's size. Tracked under the
        // CLI socket like any browser viewport so it joins the MIN that
        // drives the PTY; cleared automatically on socket close via
        // dropClientSizes(socket).
        const sessionId = msg.sessionId as string;
        const cols = msg.cols as number;
        const rows = msg.rows as number;
        if (sessionId && cols && rows) {
          cliSizeSockets.add(socket);
          recordClientSize(socket, sessionId, cols, rows);
        }
        return;
      }
      if (msg.type === 'ping') {
        // Browser keepalive — no-op, just prevents the connection from going idle
        return;
      }

      if (!BROWSER_MESSAGE_TYPES.has(msg.type)) {
        logObservabilityEvent('ws.invalid_message', {
          level: 'warn',
          requestId: socketRequestId,
          sessionId: null,
          errorCode: 'WS_INVALID_MESSAGE',
          details: { reason: 'unsupported_type', type: msg.type },
        });
        return;
      }

      // Browser client messages
      ensureSessionList();
      if (msg.type === 'unsubscribe' && typeof msg.sessionId === 'string') {
        dropSessionSize(socket, msg.sessionId);
      }
      if ((msg.type === 'input' || msg.type === 'claim:size') && typeof msg.sessionId === 'string') {
        claimSize(socket, msg.sessionId);
      }
      if (msg.type === 'subscribe' && typeof msg.sessionId === 'string') {
        const size = appliedSize.get(msg.sessionId);
        if (size) send(socket, { type: 'terminal:size', sessionId: msg.sessionId, ...size });
      }
      handleMessage(socket, msg, manager, subscriptions, dashboardClients, recordClientSize, isTerminalSocket, clientIsLoopback);
    };
    socket.on('message', (raw: Buffer | string) => {
      try {
        handleIncomingMessage(raw);
      } catch {
        logObservabilityEvent('ws.handler_failed', {
          level: 'error', requestId, errorCode: 'WS_HANDLER_FAILED',
        });
        socket.close(1011, 'Message processing failed');
      }
    });

    socket.on('close', () => {
      if (listTimer) clearTimeout(listTimer);
      clients.delete(socket);
      dashboardClients.delete(socket);
      subscriptions.delete(socket);
      dropClientSizes(socket);
      lastSeen.delete(socket);
      const socketRequestId = socketRequestIds.get(socket) ?? requestId;
      socketRequestIds.delete(socket);

      // Check if this was a remote CLI client and mark session as disconnected
      let disconnectedSessionId: string | null = null;
      let disconnectErrorCode: string | null = null;
      for (const [sessionId, client] of remoteClients) {
        if (client.ws === socket) {
          remoteClients.delete(sessionId);
          disconnectedSessionId = sessionId;
          disconnectErrorCode = 'WS_CLIENT_DISCONNECTED';
          const session = manager.getSession(sessionId);
          if (session && !['completed', 'error'].includes(session.status)) {
            const remoteAdapter = getRemoteAdapter(manager, sessionId);
            remoteAdapter?.pushEvent({
              type: 'session:end',
              sessionId,
              timestamp: Date.now(),
              data: { exitCode: null, signal: 'disconnected' },
            });
          }
        }
      }
      logObservabilityEvent('ws.disconnect', {
        requestId: socketRequestId,
        sessionId: disconnectedSessionId,
        errorCode: disconnectErrorCode,
      });
    });
  });

  // Diagnostics: snapshot of live WS / buffer state. The remote dashboard
  // freezing "after a while" almost always means data is queueing faster than
  // the tunnel drains it — `ws.bufferedAmount` climbing without bound — or a
  // session's 16MB raw ring inflating every replay. This endpoint surfaces
  // both so we can tell which it is instead of guessing. Open /api/debug/ws.
  const serverStart = Date.now();
  app.get('/api/debug/ws', async () => {
    const now = Date.now();
    const mb = (bytes: number) => Math.round((bytes / (1024 * 1024)) * 100) / 100;

    // Reverse-map sockets to the remote-CLI session they own (if any).
    const remoteBySocket = new Map<WebSocket, string>();
    for (const [sessionId, client] of remoteClients) {
      remoteBySocket.set(client.ws, sessionId);
    }

    let totalBuffered = 0;
    const clientList = [...clients].map((ws, i) => {
      const buffered = ws.bufferedAmount ?? 0;
      totalBuffered += buffered;
      const subs = subscriptions.get(ws);
      const remoteSessionId = remoteBySocket.get(ws);
      return {
        index: i,
        readyState: ws.readyState, // 1 = OPEN
        bufferedBytes: buffered,
        bufferedMB: mb(buffered),
        backpressured: buffered > WS_BUFFERED_WARN_BYTES,
        subscriptions: subs ? [...subs] : [],
        subCount: subs ? subs.size : 0,
        lastSeenMsAgo: now - (lastSeen.get(ws) ?? now),
        kind: remoteSessionId ? 'remote-cli' : (terminalSockets.has(ws) ? 'terminal' : 'browser'),
        remoteSessionId: remoteSessionId ?? null,
      };
    });

    let totalSessionRawBytes = 0;
    const sessions = manager.getAllSessions().map((s) => {
      const stats = s.getBufferStats();
      totalSessionRawBytes += stats.rawBytes;
      const bytesLast5s = s.getRecentRawBytes(5000);
      return {
        id: s.id,
        name: s.name,
        status: s.status,
        isLocal: s.isLocal,
        events: stats.events,
        rawEvents: stats.rawEvents,
        rawBytes: stats.rawBytes,
        rawMB: mb(stats.rawBytes),
        rawBytesEverWritten: stats.rawBytesEverWritten,
        rawEverMB: mb(stats.rawBytesEverWritten),
        detectBufferLen: stats.detectBufferLen,
        // Instantaneous output throughput. A session pushing MB/s is what
        // overwhelms the browser's xterm and looks like a freeze.
        bytesPerSec: Math.round(bytesLast5s / 5),
        kbPerSec: Math.round((bytesLast5s / 5 / 1024) * 10) / 10,
      };
    });

    const mem = process.memoryUsage();
    return {
      now: new Date(now).toISOString(),
      uptimeSec: Math.round((now - serverStart) / 1000),
      // Hundreds of ms here means the Node event loop was blocked — the freeze
      // is server-side synchronous work, not the network or the browser.
      eventLoopLagMs,
      maxEventLoopLagMs,
      memory: {
        rssMB: mb(mem.rss),
        heapUsedMB: mb(mem.heapUsed),
        heapTotalMB: mb(mem.heapTotal),
        externalMB: mb(mem.external),
        arrayBuffersMB: mb(mem.arrayBuffers),
      },
      ws: {
        totalClients: clients.size,
        dashboardClients: dashboardClients.size,
        totalBufferedBytes: totalBuffered,
        totalBufferedMB: mb(totalBuffered),
        backpressuredWarnBytes: WS_BUFFERED_WARN_BYTES,
        clients: clientList,
      },
      remoteClients: remoteClients.size,
      pendingResizeTimers: resizeTimers.size,
      sessions: {
        count: sessions.length,
        totalRawBytes: totalSessionRawBytes,
        totalRawMB: mb(totalSessionRawBytes),
        list: sessions,
      },
    };
  });

  // Broadcast new sessions
  manager.on('session:added', (summary: SessionSummary) => {
    broadcast(dashboardClients, { type: 'session:added', session: summary });
  });

  manager.on('session:removed', (sessionId: string) => {
    const pending = resizeTimers.get(sessionId);
    if (pending) {
      clearTimeout(pending);
      resizeTimers.delete(sessionId);
    }
    appliedSize.delete(sessionId);
    for (const perSession of clientSizes.values()) {
      perSession.delete(sessionId);
    }
    broadcast(dashboardClients, { type: 'session:removed', sessionId });
  });

  // Coalesce per-session raw output into ~one-frame batches before broadcasting.
  // A redrawing statusline emits dozens of tiny raw:output events per second;
  // forwarding each as its own WS message floods slow/backgrounded browsers with
  // thousands of micro-chunks (the 76k-rawEvents / 200-MB-queue freeze). Merging
  // a frame's worth into one chunk slashes message count and per-message overhead
  // without changing terminal semantics: the merged bytes are contiguous, so the
  // last event's offsetEnd still marks the batch's true end for replay de-dup.
  const RAW_COALESCE_MS = 16;
  interface RawPending {
    buffers: Buffer[];
    offsetEnd: number;
    timestamp: number;
    /** Unset when the batch is flushed inline (first chunk after a quiet period). */
    timer?: ReturnType<typeof setTimeout>;
    /** hrtime of the first chunk in this batch — profiling only. */
    firstEnqueueNs?: bigint;
  }
  const rawPending = new Map<string, RawPending>();
  /**
   * When each session's raw stream last flushed. Drives the Nagle-style rule
   * in the raw:output handler: quiet longer than the window → send now.
   */
  const lastRawFlushAt = new Map<string, number>();

  // Per-client output backpressure. On a link slower than the output rate, a
  // sustained flood makes ws.bufferedAmount grow without bound, so a keystroke's
  // echo queues behind seconds of stale output — "I can't type". When a client's
  // send buffer crosses HIGH we stop piling on raw frames for that session;
  // once it drains below LOW we send one terminal reset + the latest tail so the
  // client snaps to the current screen. The resync frame carries its raw range
  // explicitly so the client treats the tail as a new contiguous suffix; older
  // retained bytes can then be paged back without hiding an internal gap.
  // Terminal sockets subscribe to a single session, so
  // tracking "behind" per (ws, session) matches the bufferedAmount granularity.
  // Kept low on purpose: the backlog cap IS the worst-case added latency
  // (bytes / link-rate). 256KB over a 2MB/s link is ~125ms; 1MB would be ~500ms
  // and many seconds on a slow link. Resyncing to the live edge is cheap (one
  // reset + tail), so trigger early and often rather than letting latency build.
  const RAW_BEHIND_HIGH = 256 * 1024; // queued bytes → client is behind
  const RAW_BEHIND_LOW = 32 * 1024;   // drained below → safe to resync

  const behindRaw = new WeakMap<WebSocket, Set<string>>();

  // Build a binary raw:output frame for the terminal hot path. The old wire
  // format was base64-in-JSON: base64 inflates 33% AND compresses worse than
  // raw bytes (it destroys byte-aligned repeats deflate relies on), and the
  // client had to JSON.parse + atob a multi-KB string per frame on the main
  // thread. Binary frames send the PTY bytes verbatim — smaller on the wire,
  // better deflate ratio, and the client hands them straight to xterm. Layout:
  //   [0]      = frame type (0x01 raw output, 0x02 resync)
  //   [1]      = sessionId byte length (uint8; ids are short UUIDs)
  //   [2..2+L] = sessionId (utf8)
  //   type 01: [.. +8] = offsetEnd, then raw PTY bytes
  //   type 02: [.. +8] = rawStartOffset, [.. +8] = offsetEnd, then a terminal
  //            reset prefix + the raw tail in [rawStartOffset, offsetEnd)
  const RAW_FRAME_TYPE = 0x01;
  const encodeRawFrame = (sessionId: string, payload: Buffer, offsetEnd: number): Buffer => {
    const sid = Buffer.from(sessionId, 'utf8');
    const header = Buffer.allocUnsafe(2 + sid.length + 8);
    header[0] = RAW_FRAME_TYPE;
    header[1] = sid.length;
    sid.copy(header, 2);
    header.writeDoubleLE(offsetEnd, 2 + sid.length);
    return Buffer.concat([header, payload]);
  };
  const flushRawPending = (sessionId: string): void => {
    const pending = rawPending.get(sessionId);
    if (!pending) return;
    const tFlush = PROF.profiling ? PROF.nowNs() : 0n;
    if (pending.timer) clearTimeout(pending.timer);
    rawPending.delete(sessionId);
    lastRawFlushAt.set(sessionId, Date.now());
    if (PROF.profiling) {
      // How long the first chunk of this batch sat waiting for the coalesce window.
      const enq = pending.firstEnqueueNs;
      if (enq) PROF.markMs('coalesce.wait', Number(PROF.nowNs() - enq) / 1e6, pending.buffers.length, sessionId);
      // Time from the keystroke reaching the server to this echo being flushed.
      const li = lastInputAtNs.get(sessionId);
      if (li) {
        PROF.markMs('echo.inputToFlush', Number(PROF.nowNs() - li) / 1e6, undefined, sessionId);
        lastInputAtNs.delete(sessionId);
      }
    }
    const tConcat = PROF.profiling ? PROF.nowNs() : 0n;
    const mergedBuf = Buffer.concat(pending.buffers);
    if (PROF.profiling) PROF.mark('flush.concat', tConcat, mergedBuf.length, sessionId);
    // Binary frame for terminal sockets (the only raw subscribers in practice).
    const tEnc = PROF.profiling ? PROF.nowNs() : 0n;
    const binFrame = encodeRawFrame(sessionId, mergedBuf, pending.offsetEnd);
    if (PROF.profiling) PROF.mark('flush.encodeFrame', tEnc, binFrame.length, sessionId);
    void tFlush;
    // JSON fallback, built lazily, only if a non-terminal client is subscribed
    // to this session's raw stream (keeps the legacy path correct).
    let jsonPayload: string | null = null;
    const jsonPayloadFor = (): string => {
      if (jsonPayload === null) {
        jsonPayload = JSON.stringify({
          type: 'event',
          event: {
            type: 'raw:output',
            sessionId,
            timestamp: pending.timestamp,
            data: { data: mergedBuf.toString('base64'), offsetEnd: pending.offsetEnd },
          },
        });
      }
      return jsonPayload;
    };
    for (const [ws, subs] of subscriptions) {
      if (!subs.has(sessionId)) continue;
      const isTerminal = terminalSockets.has(ws);
      const buffered = ws.bufferedAmount ?? 0;
      let behind = behindRaw.get(ws);

      if (buffered > RAW_BEHIND_HIGH) {
        // Backlog building — stop adding live frames for this session.
        if (!behind) { behind = new Set(); behindRaw.set(ws, behind); }
        if (PROF.profiling && !behind.has(sessionId)) PROF.markMs('behind.enter', 0, buffered, sessionId);
        behind.add(sessionId);
        continue;
      }

      if (behind?.has(sessionId)) {
        if (buffered > RAW_BEHIND_LOW) continue; // still draining; keep skipping
        // Drained enough — resync to the live edge with a reset + latest tail.
        behind.delete(sessionId);
        const session = manager.getSession(sessionId);
        if (session) {
          const resync = buildRawResyncFrame(session, sessionId);
          if (PROF.profiling) {
            // Resync cost: how many bytes we re-send to snap a "behind" client
            // back to the live edge, vs the ~4KB the visible screen actually is.
            PROF.markMs('resync.sent', 0, resync.payload.length, sessionId);
          }
          if (isTerminal) {
            sendRaw(ws, resync.frame);
            const repaint = buildScreenRepaintFrame(session, sessionId);
            if (repaint) sendRaw(ws, repaint);
          } else {
            sendRaw(ws, JSON.stringify({
              type: 'event',
              event: {
                type: 'raw:output',
                sessionId,
                timestamp: pending.timestamp,
                data: { data: resync.payload.toString('base64'), offsetEnd: resync.offsetEnd },
              },
            }));
          }
        }
        continue;
      }

      const tSend = PROF.profiling ? PROF.nowNs() : 0n;
      sendRaw(ws, isTerminal ? binFrame : jsonPayloadFor());
      if (PROF.profiling) {
        PROF.mark('flush.wsSend', tSend, binFrame.length, sessionId);
        // Backlog already queued in the kernel/ws layer for this socket. If this
        // grows, the client is receiving slower than the PTY produces.
        PROF.markMs('flush.bufferedAfter', 0, ws.bufferedAmount ?? 0, sessionId);
      }
    }
  };

  // Broadcast events to subscribed clients. serialize each message ONCE here
  // rather than per subscribed client.
  manager.on('event', (event: NormalizedEvent) => {
    if (event.type === 'raw:output') {
      const rawData = event.data as RawOutputData;
      const sid = event.sessionId;
      let pending = rawPending.get(sid);
      const startsBatch = !pending;
      if (!pending) {
        pending = {
          buffers: [],
          offsetEnd: 0,
          timestamp: event.timestamp,
          firstEnqueueNs: PROF.profiling ? PROF.nowNs() : undefined,
        };
        rawPending.set(sid, pending);
      }
      pending.buffers.push(Buffer.from(rawData.data, 'base64'));
      if (typeof rawData.offsetEnd === 'number') pending.offsetEnd = rawData.offsetEnd;

      if (startsBatch) {
        // Nagle-style: the first chunk after a quiet period ships immediately.
        // A keystroke echo has nothing to coalesce with, so parking it for the
        // full window adds RAW_COALESCE_MS of pure latency to every character
        // (measured: it was ~16ms of a ~16.7ms server-side echo path). Only
        // once output is actually streaming — i.e. we already flushed inside
        // the current window — do we batch, which is where coalescing pays.
        const sinceFlush = Date.now() - (lastRawFlushAt.get(sid) ?? 0);
        if (sinceFlush >= RAW_COALESCE_MS) {
          flushRawPending(sid);
          return;
        }
        pending.timer = setTimeout(() => flushRawPending(sid), RAW_COALESCE_MS);
      }
      return;
    }

    // Non-raw event: flush this session's buffered raw first so ordering holds
    // (e.g. a status:change must not overtake the output that triggered it).
    flushRawPending(event.sessionId);
    // The flush above re-seeded lastRawFlushAt; a dead session never flushes
    // again, so drop its entry rather than retaining one per session ever seen.
    if (event.type === 'session:end') lastRawFlushAt.delete(event.sessionId);

    const eventPayload = JSON.stringify({ type: 'event', event });
    const session = event.type === 'status:change' ? manager.getSession(event.sessionId) : undefined;
    const settingsPayload = session
      ? JSON.stringify({
          type: 'session:settings',
          sessionId: event.sessionId,
          settings: sessionSettingsPayload(session),
        })
      : null;
    for (const [ws, subs] of subscriptions) {
      // Send structured events if subscribed to this session or to the
      // dashboard-wide stream. Raw terminal bytes are handled above and only go
      // to explicit per-session subscribers; otherwise an unseen noisy tab can
      // make every dashboard client parse its output.
      if (terminalSockets.has(ws)) continue;
      if (subs.has(event.sessionId) || subs.has('*')) {
        sendRaw(ws, eventPayload);
        if (settingsPayload) sendRaw(ws, settingsPayload);
      }
    }
  });

  return {
    broadcastShutdown: () => {
      broadcast(dashboardClients, { type: 'server:shutdown' });
    },
    stop: () => {
      clearInterval(livenessTimer);
      clearInterval(lagTimer);
      for (const timer of resizeTimers.values()) clearTimeout(timer);
      resizeTimers.clear();
    },
    setCliSize,
    dropCliSize,
  };
}

// True when the WebSocket peer is on the same machine as this coordinator.
// `session.isLocal` only means "the PTY runs in this coordinator process" — it
// says nothing about where the BROWSER is. The clipboard-image shortcut (forward
// Ctrl-V so the CLI reads the shared OS clipboard) is only valid when the two
// actually share a clipboard, i.e. the browser is loopback. A browser reaching a
// `--host 0.0.0.0` server over the LAN is NOT loopback, so its pasted image must
// be uploaded to this machine instead. (An SSH `-L` localhost tunnel still reads
// as loopback here — a known corner the upload path can't distinguish.)
export function isLoopbackAddress(ip: string | undefined): boolean {
  if (!ip) return false;
  const addr = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  return addr === '127.0.0.1' || addr === '::1' || addr === 'localhost' || addr.startsWith('127.');
}

function handleMessage(
  socket: WebSocket,
  msg: WSMessage,
  manager: SessionManager,
  subscriptions: Map<WebSocket, Set<string>>,
  dashboardClients: Set<WebSocket>,
  recordClientSize: (socket: WebSocket, sessionId: string, cols: number, rows: number) => void,
  isTerminalSocket: boolean,
  clientIsLoopback: boolean,
): void {
  const subs = subscriptions.get(socket);
  if (!subs) return;

  switch (msg.type) {
    case 'subscribe': {
      const sessionId = msg.sessionId as string;
      if (sessionId) {
        subs.add(sessionId);
        // Send recent events for this session
        const session = manager.getSession(sessionId);
        if (session) {
          const fromOffset = typeof msg.fromOffset === 'number'
            ? msg.fromOffset
            : Number(msg.fromOffset);
          // Re-activating a tab that sat hidden behind a busy agent can leave a
          // multi-MB catch-up gap (up to the whole 16MB ring). Streaming all of
          // it as base64 JSON — and having the browser parse every redraw frame
          // — is what made switching to such a tab hang for seconds. Past one
          // resync tail's worth, jump straight to the live edge instead; the
          // client pages the skipped bytes back in via "Load earlier".
          if (
            isTerminalSocket &&
            Number.isFinite(fromOffset) &&
            fromOffset > 0 &&
            session.getBufferStats().rawBytesEverWritten - fromOffset > RAW_RESYNC_TAIL_BYTES
          ) {
            sendRaw(socket, buildRawResyncFrame(session, sessionId).frame);
            const repaint = buildScreenRepaintFrame(session, sessionId);
            if (repaint) sendRaw(socket, repaint);
            break;
          }
          const resuming = Number.isFinite(fromOffset) && fromOffset > 0;
          const events = resuming
            ? [
                ...session.getRawEventsSince(fromOffset),
                ...(isTerminalSocket ? [] : session.getRecentStructuredEvents()),
              ].sort((a, b) => a.timestamp - b.timestamp)
            : (isTerminalSocket
                ? session.getRecentEvents().filter((event) => event.type === 'raw:output')
                : session.getRecentEvents());
          // A fresh viewer replays only the latest INITIAL_RAW_REPLAY_BYTES.
          // When that tail starts mid-stream it lacks the terminal state set
          // before it (a wrapper's scroll region, the screen an incremental
          // TUI drew earlier), so the replay alone leaves a stale screen that
          // later diff redraws land on off by a row. Finish it with the
          // mirror's repaint, captured now so it matches the replay's end.
          const trailer = isTerminalSocket && !resuming && replayStartsMidStream(events)
            ? buildScreenRepaintFrame(session, sessionId)
            : null;
          sendEventBatches(socket, sessionId, events, trailer);
        }
      }
      break;
    }
    case 'subscribe:all': {
      // Subscribe to structured live events for every session (used for
      // status/settings updates across the dashboard) but DO NOT replay or
      // stream raw terminal bytes here. Replaying or streaming N sessions of
      // raw output saturates bandwidth-limited tunnels and makes browsers parse
      // unseen tabs. Clients request per-session raw output via
      // `subscribe { sessionId }` when the user actually views that session.
      subs.add('*');
      break;
    }
    case 'unsubscribe': {
      const sessionId = msg.sessionId as string;
      if (sessionId) subs.delete(sessionId);
      break;
    }
    case 'input': {
      const sessionId = msg.sessionId as string;
      const data = msg.data as string;
      if (sessionId && data) {
        const tIn = PROF.profiling ? PROF.nowNs() : 0n;
        const session = manager.getSession(sessionId);
        session?.write(data);
        if (PROF.profiling) {
          PROF.mark('ws.inputWrite', tIn, data.length, sessionId);
          lastInputAtNs.set(sessionId, PROF.nowNs());
        }
      }
      break;
    }
    case 'mark:seen': {
      const sessionId = msg.sessionId as string;
      if (sessionId) manager.getSession(sessionId)?.markSeen();
      break;
    }
    case 'resize': {
      const sessionId = msg.sessionId as string;
      const cols = msg.cols as number;
      const rows = msg.rows as number;
      if (sessionId && cols && rows) {
        // Record this client's reported size; the most recently used viewer
        // (capped by any CLI terminal) drives the PTY.
        recordClientSize(socket, sessionId, cols, rows);
      }
      break;
    }
    case 'redraw': {
      const sessionId = msg.sessionId as string;
      if (sessionId) {
        const session = manager.getSession(sessionId);
        session?.redraw();
      }
      break;
    }
    case 'history:load': {
      const sessionId = msg.sessionId as string;
      const fromOffset = typeof msg.fromOffset === 'number'
        ? msg.fromOffset
        : Number(msg.fromOffset);
      // Optional upper bound: a client that already holds the newer bytes asks
      // for just the older delta, so paging back costs one bounded chunk rather
      // than a re-send of everything up to the live end. Absent (older clients)
      // means "up to the end", the previous behaviour.
      const rawTo = msg.toOffset;
      const toOffset = rawTo === undefined || rawTo === null
        ? undefined
        : Number(rawTo);
      if (!sessionId || !Number.isFinite(fromOffset)) break;
      if (toOffset !== undefined && !Number.isFinite(toOffset)) break;
      const session = manager.getSession(sessionId);
      if (!session) {
        // Always answer so the client clears its loading state instead of
        // retrying and then waiting out its timeout. No session here means
        // there is no earlier history to show.
        send(socket, {
          type: 'history:snapshot',
          sessionId,
          startOffset: fromOffset,
          endOffset: fromOffset,
          data: [],
          reachedEarliest: true,
        });
        break;
      }
      const snapshot = session.getRawHistorySnapshot(fromOffset, toOffset);
      send(socket, {
        type: 'history:snapshot',
        sessionId,
        startOffset: snapshot.startOffset,
        endOffset: snapshot.endOffset,
        data: snapshot.chunks,
        reachedEarliest: snapshot.reachedEarliest,
      });
      break;
    }
    case 'clipboard:image': {
      void handleClipboardImage(socket, msg, manager, clientIsLoopback).catch(() => {
        send(socket, { type: 'clipboard:image:result', sessionId: msg.sessionId, ok: false,
          mode: 'error', error: 'Clipboard operation failed' });
      });
      break;
    }
    case 'set:autoApprove': {
      const sessionId = msg.sessionId as string;
      const value = !!msg.value;
      if (sessionId) {
        const session = manager.setSessionSettings(sessionId, { autoApprove: value });
        if (session) {
          // Broadcast to all clients so all devices stay in sync
          broadcast(dashboardClients, { type: 'session:settings', sessionId, settings: sessionSettingsPayload(session) });
        }
      }
      break;
    }
    case 'set:autoCompact': {
      const sessionId = msg.sessionId as string;
      const value = !!msg.value;
      if (sessionId) {
        const session = manager.setSessionSettings(sessionId, { autoCompact: value });
        if (session) {
          broadcast(dashboardClients, { type: 'session:settings', sessionId, settings: sessionSettingsPayload(session) });
        }
      }
      break;
    }
    case 'set:repeat': {
      const sessionId = msg.sessionId as string;
      const intervalSeconds = typeof msg.intervalSeconds === 'number'
        ? msg.intervalSeconds
        : Number(msg.intervalSeconds);
      if (sessionId) {
        const patch = {
          ...(typeof msg.enabled === 'boolean' ? { repeatEnabled: msg.enabled } : {}),
          ...(typeof msg.command === 'string' ? { repeatCommand: msg.command } : {}),
          ...(Number.isFinite(intervalSeconds) ? { repeatIntervalSeconds: intervalSeconds } : {}),
          ...(typeof msg.clear === 'boolean' ? { repeatClear: msg.clear } : {}),
        };
        const session = manager.setSessionSettings(sessionId, {
          ...patch,
        });
        if (session) {
          broadcast(dashboardClients, { type: 'session:settings', sessionId, settings: sessionSettingsPayload(session) });
        }
      }
      break;
    }
    case 'set:tags': {
      const sessionId = msg.sessionId as string;
      const tags = Array.isArray(msg.tags) ? msg.tags.filter((tag): tag is string => typeof tag === 'string') : [];
      if (sessionId) {
        const session = manager.setSessionSettings(sessionId, { tags });
        if (session) {
          broadcast(dashboardClients, { type: 'session:settings', sessionId, settings: sessionSettingsPayload(session) });
        }
      }
      break;
    }
    case 'set:tabOrder': {
      if (isTerminalSocket) break;
      const ids = manager.setTabOrder(msg.ids as string[]);
      if (ids) broadcast(dashboardClients, { type: 'session:tabOrder', ids });
      break;
    }
    case 'set:autoCompactMinutes': {
      const minutes = typeof msg.minutes === 'number' ? msg.minutes : Number(msg.minutes);
      if (Number.isFinite(minutes)) {
        const value = manager.setAutoCompactMinutes(minutes);
        broadcast(dashboardClients, { type: 'settings:autoCompactMinutes', minutes: value });
      }
      break;
    }
  }
}

async function handleClipboardImage(
  socket: WebSocket,
  msg: WSMessage,
  manager: SessionManager,
  clientIsLoopback: boolean,
): Promise<void> {
  const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
  const mimeType = typeof msg.mimeType === 'string' ? msg.mimeType : '';
  const data = typeof msg.data === 'string' ? msg.data : '';
  const session = sessionId ? manager.getSession(sessionId) : undefined;

  if (!session || !mimeType || !data) {
    send(socket, {
      type: 'clipboard:image:result',
      sessionId,
      ok: false,
      mode: 'error',
      error: session ? 'Invalid clipboard image payload' : 'Session not found',
    });
    return;
  }

  // Shortcut only when the browser and the PTY truly share one OS clipboard:
  // the session is local to this coordinator AND the browser is on this same
  // machine (loopback). Then the image the user pasted is already on the system
  // clipboard, so just forward the paste keystroke and let the CLI read it
  // directly (an actual image, not a path). When the browser is remote — e.g.
  // reaching a `--host 0.0.0.0` server over the LAN — the clipboards are NOT
  // shared, so fall through to upload the pasted bytes to THIS machine and
  // insert a path the CLI here can actually read.
  if (session.isLocal && clientIsLoopback) {
    send(socket, {
      type: 'clipboard:image:result',
      sessionId,
      ok: true,
      mode: 'remote-clipboard',
    });
    session.write('\x16');
    return;
  }

  // The user ssh'd from this session's shell to another machine: the agent
  // there cannot read a file saved here, so put the image on that machine.
  // Any session whose PTY runs in this process (CLI- or web-created) can tell;
  // IPC-registered sessions report null.
  const sshTarget = parseSshCommand(await session.foregroundCommand() ?? []);
  if (sshTarget) {
    const image = decodeImage(data, mimeType);
    if (!image) {
      send(socket, { type: 'clipboard:image:result', sessionId, ok: false, mode: 'error',
        error: `Unsupported image clipboard payload. Supported types: ${Object.keys(IMAGE_EXTENSIONS).join(', ')}` });
      return;
    }
    try {
      const remotePath = await uploadImageOverSsh(sshTarget, IMAGE_EXTENSIONS[mimeType], image);
      send(socket, { type: 'clipboard:image:result', sessionId, ok: true, mode: 'path', path: remotePath });
      session.paste(remotePath);
    } catch (err) {
      // Never paste a path the remote side cannot open.
      send(socket, { type: 'clipboard:image:result', sessionId, ok: false, mode: 'error',
        error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  const result = await syncClipboardImageToRemote(sessionId, mimeType, data);
  send(socket, {
    type: 'clipboard:image:result',
    sessionId,
    ok: result.ok,
    mode: result.mode,
    path: result.path,
    error: result.error,
  });

  if (!result.ok) return;
  if (result.mode === 'remote-clipboard') {
    session.write('\x16');
    return;
  }
  if (result.path) {
    session.paste(result.path);
  }
}

function sessionSettingsPayload(session: NonNullable<ReturnType<SessionManager['getSession']>>): Record<string, unknown> {
  return {
    autoApprove: session.autoApprove,
    autoCompact: session.autoCompact,
    repeatEnabled: session.repeatEnabled,
    repeatCommand: session.repeatCommand,
    repeatIntervalSeconds: session.repeatIntervalSeconds,
    repeatClear: session.repeatClear,
    nextRepeatAt: session.summary.nextRepeatAt ?? null,
    nextAutoCompactAt: session.summary.nextAutoCompactAt ?? null,
    tags: session.tags,
  };
}

// Soft cap on per-socket buffered bytes. Above this we log a warning so we
// can spot pathological cases; we don't drop messages — the underlying ws
// library will continue to queue, and the callback form of ws.send() lets
// callers chain large replays serially instead of blasting them at once.
const WS_BUFFERED_WARN_BYTES = 4 * 1024 * 1024;
const REPLAY_BATCH_RAW_BYTES = 256 * 1024;
const replayDeferredPayloads = new WeakMap<WebSocket, Array<string | Buffer>>();

function warnIfBackpressured(ws: WebSocket): void {
  if (ws.bufferedAmount > WS_BUFFERED_WARN_BYTES) {
    logObservabilityEvent('ws.backpressure', {
      level: 'warn',
      requestId: null,
      sessionId: null,
      errorCode: 'WS_BACKPRESSURE',
      details: { bufferedAmount: ws.bufferedAmount },
    });
  }
}

/** Send an already-serialized payload — lets callers stringify (or pre-encode a
 *  binary frame) once and fan the same payload out to many sockets instead of
 *  re-encoding per client. A Buffer is sent as a binary frame, a string as text. */
function sendRaw(ws: WebSocket, payload: string | Buffer): void {
  if (ws.readyState !== 1) return; // not OPEN
  const deferred = replayDeferredPayloads.get(ws);
  if (deferred) {
    deferred.push(payload);
    return;
  }
  warnIfBackpressured(ws);
  ws.send(payload);
}

function send(ws: WebSocket, data: unknown, onWritten?: (err?: Error) => void): void {
  if (ws.readyState !== 1) { // not OPEN
    onWritten?.(new Error('ws not open'));
    return;
  }
  warnIfBackpressured(ws);
  ws.send(JSON.stringify(data), (err?: Error) => onWritten?.(err));
}

function estimateReplayEventBytes(event: NormalizedEvent): number {
  if (event.type !== 'raw:output') return 1024;
  const data = event.data as RawOutputData;
  return Math.ceil((data.data.length * 3) / 4);
}

/** Whether replayed raw events begin after byte 0 of the session's stream. */
function replayStartsMidStream(events: NormalizedEvent[]): boolean {
  const first = events.find((event) => event.type === 'raw:output');
  const data = first?.data as { data?: string; offsetEnd?: number } | undefined;
  if (!data || typeof data.offsetEnd !== 'number' || typeof data.data !== 'string') return false;
  return data.offsetEnd - Buffer.byteLength(data.data, 'base64') > 0;
}

/**
 * Replay `events` in bounded batches. `trailer` (a binary frame) is sent right
 * after the last batch and before any live output deferred meanwhile, so it
 * lands exactly where the replay ends.
 */
function sendEventBatches(ws: WebSocket, sessionId: string, events: NormalizedEvent[], trailer?: Buffer | null): void {
  const batches: NormalizedEvent[][] = [];
  let batch: NormalizedEvent[] = [];
  let batchBytes = 0;

  for (const event of events) {
    const bytes = estimateReplayEventBytes(event);
    if (batch.length > 0 && batchBytes + bytes > REPLAY_BATCH_RAW_BYTES) {
      batches.push(batch);
      batch = [];
      batchBytes = 0;
    }
    batch.push(event);
    batchBytes += bytes;
  }
  if (batch.length > 0 || batches.length === 0) batches.push(batch);

  if (batches.length > 1 || trailer) {
    replayDeferredPayloads.set(ws, []);
  }

  let index = 0;
  const sendNext = (err?: Error) => {
    if (err) {
      replayDeferredPayloads.delete(ws);
      return;
    }
    const next = batches[index++];
    if (!next) {
      const deferred = replayDeferredPayloads.get(ws) ?? [];
      replayDeferredPayloads.delete(ws);
      if (trailer) sendRaw(ws, trailer);
      for (const payload of deferred) sendRaw(ws, payload);
      return;
    }
    send(ws, { type: 'event:batch', sessionId, events: next }, sendNext);
  };
  sendNext();
}

function broadcast(clients: Set<WebSocket>, data: unknown): void {
  const payload = JSON.stringify(data);
  for (const ws of clients) {
    sendRaw(ws, payload);
  }
}

function handleRemoteRegister(
  socket: WebSocket,
  msg: WSMessage,
  manager: SessionManager,
  remoteClients: Map<string, RemoteCLIClient>,
): void {
  const sessionId = msg.sessionId as string;
  const name = msg.name as string;
  const adapterInfo = msg.adapterInfo as BaseAdapter['info'];
  const cwd = (msg.cwd as string) || process.cwd();
  const hostname = (msg.hostname as string) || 'remote';

  if (!sessionId || !name || !adapterInfo) return;

  // If this sessionId already exists (reconnect), remove old session first
  const existing = remoteClients.get(sessionId);
  if (existing) {
    remoteClients.delete(sessionId);
    manager.removeSession(sessionId);
  }

  // Track the remote client
  remoteClients.set(sessionId, { ws: socket, sessionId });

  // Create a RemoteAdapter for this session
  const remoteAdapter = new RemoteAdapter(
    { sessionId, toolArgs: [], cwd },
    adapterInfo,
  );

  // Forward dashboard commands to the remote CLI via WebSocket
  remoteAdapter.onWrite = (data) => {
    send(socket, { type: 'input', sessionId, data });
  };
  remoteAdapter.onResize = (cols, rows) => {
    send(socket, { type: 'resize', sessionId, cols, rows });
  };
  remoteAdapter.onKill = (signal) => {
    send(socket, { type: 'kill', sessionId, signal });
  };

  const session = manager.addSession(sessionId, name, remoteAdapter, {
    cwd,
    hostname,
  });
  session.start();

  // Acknowledge registration
  send(socket, { type: 'registered', sessionId });
}

function handleRemoteEvent(
  msg: WSMessage,
  manager: SessionManager,
  _remoteClients: Map<string, RemoteCLIClient>,
): void {
  const event = msg.event as NormalizedEvent;
  if (!event || !event.sessionId) return;

  const remoteAdapter = getRemoteAdapter(manager, event.sessionId);
  remoteAdapter?.pushEvent(event);
}
