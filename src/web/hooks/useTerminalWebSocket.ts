import { useCallback, useEffect, useRef } from 'react';
import {
  applyHistorySnapshot,
  getSessionMeta,
  writeResyncToTerminal,
  writeToTerminal,
} from '../terminalBus';
import { bytesToBinaryString } from '../base64';
import { setTerminalSize } from '../terminalSize';
import { useServerStore, LOCAL_SERVER } from './useServers';
import { useSessionStore, type NormalizedEvent } from './useSessions';

type WSMessage = {
  type: string;
  [key: string]: unknown;
};

export interface ClipboardImagePaste {
  mimeType: string;
  filename?: string;
  data: string;
  size: number;
}

const REPLAY_GROUP_BYTES = 64 * 1024;

// Reused across every binary frame — decoding the few session-id header bytes
// is stateless, so allocating a fresh TextDecoder per frame (the hottest path
// in the app) was pure GC pressure during heavy output.
const SID_DECODER = new TextDecoder();

function wsUrlForServer(serverUrl: string): string {
  if (serverUrl === LOCAL_SERVER) {
    return `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}/ws?terminal=1`;
  }
  return `${serverUrl.replace(/^http/, 'ws')}/ws?terminal=1`;
}

// Replay batches still arrive as base64-in-JSON (a cold path). Decode each chunk
// to a latin1 binary string at the boundary so the rest of the pipeline only
// ever sees binary strings (the live path delivers those directly).
function writeRawBatch(sessionId: string, events: NormalizedEvent[]): void {
  let group: string[] = [];
  let groupBytes = 0;
  let groupOffsetEnd: number | undefined;

  const flushGroup = () => {
    if (group.length === 0) return;
    writeToTerminal(sessionId, group.join(''), groupOffsetEnd, true);
    group = [];
    groupBytes = 0;
    groupOffsetEnd = undefined;
  };

  for (const event of events) {
    if (event.type !== 'raw:output') continue;
    const data = event.data as { data: string; offsetEnd?: number };
    const bin = atob(data.data);
    group.push(bin);
    groupBytes += bin.length;
    if (typeof data.offsetEnd === 'number') groupOffsetEnd = data.offsetEnd;
    if (groupBytes >= REPLAY_GROUP_BYTES) flushGroup();
  }
  flushGroup();
}

export function useTerminalWebSocket(sessionId: string, isActive: boolean) {
  const serverUrl = useSessionStore((state) =>
    state.sessions.find((session) => session.id === sessionId)?.serverUrl,
  );
  const token = useServerStore((state) =>
    serverUrl ? state.servers.find((server) => server.url === serverUrl)?.token : undefined,
  );

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const subscribedRef = useRef(false);
  const activeRef = useRef(isActive);
  const lastSizeRef = useRef<{ cols: number; rows: number } | null>(null);

  const clearTimers = useCallback(() => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (pingTimerRef.current) {
      clearInterval(pingTimerRef.current);
      pingTimerRef.current = null;
    }
  }, []);

  const send = useCallback((msg: WSMessage) => {
    const ws = wsRef.current;
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }, []);

  const subscribe = useCallback((ws = wsRef.current) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (subscribedRef.current) return;
    if (document.visibilityState === 'hidden') return;
    const { highestOffset } = getSessionMeta(sessionId);
    ws.send(JSON.stringify({
      type: 'subscribe',
      sessionId,
      fromOffset: highestOffset > 0 ? highestOffset : undefined,
    }));
    subscribedRef.current = true;
    const size = lastSizeRef.current;
    if (size) ws.send(JSON.stringify({ type: 'resize', sessionId, ...size }));
    ws.send(JSON.stringify({ type: 'redraw', sessionId }));
  }, [sessionId]);

  const unsubscribe = useCallback(() => {
    if (!subscribedRef.current) return;
    send({ type: 'unsubscribe', sessionId });
    subscribedRef.current = false;
  }, [send, sessionId]);

  // Live raw output now arrives as a binary WS frame (see the server's
  // encodeRawFrame): [type:1][sidLen:1][sid][offsetEnd:f64 LE][raw bytes].
  // No base64, no JSON — decode the header and hand the raw bytes straight to
  // the terminal as a latin1 binary string.
  const handleBinaryFrame = useCallback((buf: ArrayBuffer) => {
    if (buf.byteLength < 3) return;
    const view = new DataView(buf);
    const frameType = view.getUint8(0);
    if (frameType === 0x03) {
      // Screen repaint from the server's mirror, sent after a resync tail:
      // [type][sidLen][sid][bytes]. A view of the present, not byte history —
      // render it, but keep it out of the offset-tracked raw cache.
      const sidLen = view.getUint8(1);
      if (buf.byteLength < 2 + sidLen) return;
      const sid = SID_DECODER.decode(new Uint8Array(buf, 2, sidLen));
      if (sid !== sessionId) return;
      writeToTerminal(sessionId, bytesToBinaryString(new Uint8Array(buf, 2 + sidLen)));
      return;
    }
    if (buf.byteLength < 10) return;
    if (frameType !== 0x01 && frameType !== 0x02) return;
    const sidLen = view.getUint8(1);
    const headerEnd = 2 + sidLen + (frameType === 0x02 ? 16 : 8);
    if (buf.byteLength < headerEnd) return;
    const sid = SID_DECODER.decode(new Uint8Array(buf, 2, sidLen));
    if (sid !== sessionId) return;
    const bin = bytesToBinaryString(new Uint8Array(buf, headerEnd));
    if (frameType === 0x02) {
      const rawStartOffset = view.getFloat64(2 + sidLen, true);
      const offsetEnd = view.getFloat64(2 + sidLen + 8, true);
      writeResyncToTerminal(sessionId, bin, rawStartOffset, offsetEnd);
    } else {
      const offsetEnd = view.getFloat64(2 + sidLen, true);
      writeToTerminal(sessionId, bin, offsetEnd, false);
    }
  }, [sessionId]);

  const handleMessage = useCallback((msg: WSMessage) => {
    switch (msg.type) {
      case 'terminal:size': {
        if (msg.sessionId === sessionId) {
          setTerminalSize(sessionId, { cols: Number(msg.cols), rows: Number(msg.rows) });
        }
        break;
      }
      case 'event': {
        const event = msg.event as NormalizedEvent;
        if (event?.sessionId !== sessionId || event.type !== 'raw:output') return;
        const data = event.data as { data: string; offsetEnd?: number };
        // Legacy JSON raw path (non-terminal subscribers); decode base64 here.
        writeToTerminal(sessionId, atob(data.data), data.offsetEnd);
        break;
      }
      case 'event:batch': {
        if (msg.sessionId !== sessionId) return;
        writeRawBatch(sessionId, (msg.events as NormalizedEvent[]) ?? []);
        break;
      }
      case 'history:snapshot': {
        if (msg.sessionId !== sessionId) return;
        applyHistorySnapshot(sessionId, {
          startOffset: Number(msg.startOffset),
          endOffset: Number(msg.endOffset),
          chunks: Array.isArray(msg.data) ? (msg.data as string[]) : [],
          reachedEarliest: !!msg.reachedEarliest,
        });
        break;
      }
    }
  }, [sessionId]);

  useEffect(() => {
    activeRef.current = isActive;
    if (isActive) {
      subscribe();
    } else {
      unsubscribe();
    }
  }, [isActive, subscribe, unsubscribe]);

  // The PTY follows whichever device was used last. Typing claims it on the
  // server; reading by wheel/touch or a tap/click claims it too, so returning
  // to desktop history after using the phone restores the desktop grid.
  // Only a short, still press counts: claiming resizes the PTY and makes the
  // agent redraw, which would wipe a long-press or drag text selection that
  // is still in progress.
  useEffect(() => {
    let lastClaim = 0;
    let press: { x: number; y: number; t: number } | null = null;
    let touch: { x: number; y: number; t: number } | null = null;
    const inTerminal = (event: Event) => event.target instanceof Element
      && event.target.closest('[data-terminal-session]')?.getAttribute('data-terminal-session') === sessionId;
    const claim = () => {
      if (!activeRef.current || !subscribedRef.current || document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastClaim < 500) return;
      lastClaim = now;
      send({ type: 'claim:size', sessionId });
    };
    const onFocus = () => {
      // Tiled panes are all subscribed. Only the selected pane should claim
      // its size on window focus; pointer/scroll events target their own pane.
      if (useSessionStore.getState().activeSessionId === sessionId) claim();
    };
    const onWheel = (e: WheelEvent) => {
      if (inTerminal(e) && !e.ctrlKey && !e.shiftKey && e.deltaY !== 0) claim();
    };
    const onTouchStart = (e: TouchEvent) => {
      const point = e.touches.length === 1 && inTerminal(e)
        && e.target instanceof Element && e.target.closest('.xterm') ? e.touches[0] : null;
      touch = point ? { x: point.clientX, y: point.clientY, t: Date.now() } : null;
    };
    const onTouchMove = (e: TouchEvent) => {
      const point = e.touches.length === 1 ? e.touches[0] : null;
      if (!touch || !point) return;
      // A long press belongs to text selection, including subsequent dragging.
      if (Date.now() - touch.t > 400) { touch = null; return; }
      if (Math.abs(point.clientY - touch.y) > 10 && Math.abs(point.clientY - touch.y) > Math.abs(point.clientX - touch.x)) {
        claim();
        touch = null;
      }
    };
    const onTouchEnd = () => { touch = null; };
    const onPointerDown = (e: PointerEvent) => {
      press = e.isPrimary && inTerminal(e) ? { x: e.clientX, y: e.clientY, t: Date.now() } : null;
    };
    const onPointerUp = (e: PointerEvent) => {
      const start = press;
      press = null;
      if (!start || !e.isPrimary) return;
      if (Date.now() - start.t > 400) return;
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) return;
      claim();
    };
    const onPointerCancel = () => { press = null; };
    window.addEventListener('focus', onFocus);
    document.addEventListener('wheel', onWheel, { capture: true, passive: true });
    document.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
    document.addEventListener('touchmove', onTouchMove, { capture: true, passive: true });
    document.addEventListener('touchend', onTouchEnd, { capture: true, passive: true });
    document.addEventListener('touchcancel', onTouchEnd, { capture: true, passive: true });
    document.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
    document.addEventListener('pointerup', onPointerUp, { capture: true, passive: true });
    document.addEventListener('pointercancel', onPointerCancel, { capture: true, passive: true });
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('wheel', onWheel, true);
      document.removeEventListener('touchstart', onTouchStart, true);
      document.removeEventListener('touchmove', onTouchMove, true);
      document.removeEventListener('touchend', onTouchEnd, true);
      document.removeEventListener('touchcancel', onTouchEnd, true);
      document.removeEventListener('pointerdown', onPointerDown, { capture: true });
      document.removeEventListener('pointerup', onPointerUp, { capture: true });
      document.removeEventListener('pointercancel', onPointerCancel, { capture: true });
    };
  }, [send, sessionId]);

  useEffect(() => {
    const visibilityChanged = () => {
      if (document.visibilityState === 'hidden') unsubscribe();
      else if (activeRef.current) subscribe();
    };
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => document.removeEventListener('visibilitychange', visibilityChanged);
  }, [subscribe, unsubscribe]);

  useEffect(() => {
    if (serverUrl === undefined) return;

    let disposed = false;
    const resolvedServerUrl = serverUrl;
    const protocols = token && resolvedServerUrl !== LOCAL_SERVER
      ? [`swarmie-token.${token}`]
      : undefined;

    const connect = () => {
      if (disposed) return;
      clearTimers();
      const ws = protocols
        ? new WebSocket(wsUrlForServer(resolvedServerUrl), protocols)
        : new WebSocket(wsUrlForServer(resolvedServerUrl));
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;
      subscribedRef.current = false;

      ws.onopen = () => {
        if (disposed || wsRef.current !== ws) {
          ws.close();
          return;
        }
        if (activeRef.current) subscribe(ws);
        pingTimerRef.current = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping' }));
          }
        }, 15000);
      };

      ws.onmessage = (ev) => {
        if (disposed || wsRef.current !== ws) return;
        const data = ev.data;
        if (typeof data !== 'string') {
          // Binary raw-output frame (ArrayBuffer) — the hot path.
          try { handleBinaryFrame(data as ArrayBuffer); } catch { /* ignore */ }
          return;
        }
        try {
          handleMessage(JSON.parse(data) as WSMessage);
        } catch {
          // ignore malformed messages on this per-terminal stream
        }
      };

      ws.onclose = (event) => {
        if (disposed || wsRef.current !== ws) return;
        clearTimers();
        wsRef.current = null;
        subscribedRef.current = false;
        if (event.code === 4001) return;
        reconnectTimerRef.current = setTimeout(connect, 2000);
      };

      ws.onerror = () => {
        if (disposed || wsRef.current !== ws) return;
        ws.close();
      };
    };

    connect();

    return () => {
      disposed = true;
      clearTimers();
      const ws = wsRef.current;
      wsRef.current = null;
      subscribedRef.current = false;
      if (ws && ws.readyState !== WebSocket.CLOSED) {
        ws.close();
      }
    };
  }, [clearTimers, handleMessage, handleBinaryFrame, serverUrl, sessionId, subscribe, token]);

  const sendInput = useCallback((data: string) => {
    send({ type: 'input', sessionId, data });
  }, [send, sessionId]);

  const sendResize = useCallback((cols: number, rows: number) => {
    lastSizeRef.current = { cols, rows };
    if (activeRef.current && subscribedRef.current && document.visibilityState !== 'hidden') {
      send({ type: 'resize', sessionId, cols, rows });
    }
  }, [send, sessionId]);

  const sendRedraw = useCallback(() => {
    send({ type: 'redraw', sessionId });
  }, [send, sessionId]);

  // toOffset bounds the reply to [fromOffset, toOffset) — the caller already
  // holds everything newer, so this keeps a page bounded instead of re-sending
  // the whole ring up to the live end.
  const sendLoadHistory = useCallback((fromOffset: number, toOffset?: number) => {
    return send({ type: 'history:load', sessionId, fromOffset, toOffset });
  }, [send, sessionId]);

  const sendClipboardImage = useCallback((image: ClipboardImagePaste) => {
    return send({
      type: 'clipboard:image',
      sessionId,
      mimeType: image.mimeType,
      filename: image.filename,
      size: image.size,
      data: image.data,
    });
  }, [send, sessionId]);

  return { sendInput, sendResize, sendRedraw, sendLoadHistory, sendClipboardImage };
}
