import { randomBytes } from 'node:crypto';
import type { WebSocket } from 'ws';
import { hashPassword, isLegacyHash, isNewPassword, isPasswordHash, verifyPassword } from './password.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { loadConfig, replacePasswordHash } from '../cli/config.js';
import { logObservabilityEvent, resolveRequestId } from './observability.js';

const COOKIE_NAME = 'swarmie-auth';
const WS_TOKEN_PROTOCOL_PREFIX = 'swarmie-token.';

function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = Object.create(null);
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    cookies[key] = value;
  }
  return cookies;
}

function parseWebSocketProtocolToken(header: string | string[] | undefined): string | null {
  if (!header) return null;
  const raw = Array.isArray(header) ? header.join(',') : header;
  for (const protocol of raw.split(',').map((part) => part.trim())) {
    if (protocol.startsWith(WS_TOKEN_PROTOCOL_PREFIX)) {
      return protocol.slice(WS_TOKEN_PROTOCOL_PREFIX.length);
    }
  }
  return null;
}

const PAGE_STYLE = `
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: var(--bg); color: var(--fg); display: flex; align-items: center; justify-content: center; min-height: 100vh; }
    .card { background: var(--header-bg); border-radius: 12px; padding: 2rem; width: 100%; max-width: 360px; box-shadow: 0 8px 32px rgba(0,0,0,0.3); }
    h1 { font-size: 1.5rem; margin-bottom: 0.5rem; text-align: center; }
    .subtitle { font-size: 0.875rem; color: var(--text-secondary); text-align: center; margin-bottom: 1.5rem; }
    label { display: block; margin-bottom: 0.5rem; font-size: 0.875rem; color: var(--text-secondary); }
    input[type="password"] { width: 100%; padding: 0.75rem; border: 1px solid var(--border); border-radius: 8px; background: var(--selected-bg); color: var(--fg); font-size: 1rem; outline: none; margin-bottom: 0.75rem; }
    input[type="password"]:focus { border-color: var(--accent); }
    button { width: 100%; padding: 0.75rem; margin-top: 0.5rem; border: none; border-radius: 8px; background: var(--accent); color: #fff; font-size: 1rem; cursor: pointer; font-weight: 600; }
    button:hover { opacity: 0.85; }
    .error { color: var(--error); font-size: 0.875rem; margin-top: 0.75rem; text-align: center; display: none; }
`;

// Theme data embedded for login/setup pages (mirrors src/web/themes.ts)
const THEME_SCRIPT = `<script>
(function() {
  var themes = {
    'github-dark': { bg:'#0d1117', fg:'#c9d1d9', headerBg:'#161b22', border:'#30363d', textSecondary:'#8b949e', accent:'#58a6ff', selectedBg:'#0d1117', error:'#f85149' },
    'dracula': { bg:'#282a36', fg:'#f8f8f2', headerBg:'#21222c', border:'#44475a', textSecondary:'#6272a4', accent:'#8be9fd', selectedBg:'#282a36', error:'#ff5555' },
    'nord': { bg:'#2e3440', fg:'#d8dee9', headerBg:'#3b4252', border:'#4c566a', textSecondary:'#81a1c1', accent:'#88c0d0', selectedBg:'#2e3440', error:'#bf616a' },
    'monokai': { bg:'#272822', fg:'#f8f8f2', headerBg:'#1e1f1c', border:'#3e3d32', textSecondary:'#75715e', accent:'#66d9ef', selectedBg:'#272822', error:'#f92672' },
    'solarized-dark': { bg:'#002b36', fg:'#839496', headerBg:'#073642', border:'#586e75', textSecondary:'#657b83', accent:'#268bd2', selectedBg:'#002b36', error:'#dc322f' },
    'solarized-light': { bg:'#fdf6e3', fg:'#657b83', headerBg:'#eee8d5', border:'#93a1a1', textSecondary:'#93a1a1', accent:'#268bd2', selectedBg:'#fdf6e3', error:'#dc322f' }
  };
  var name = null;
  try { name = localStorage.getItem('swarmie-theme'); } catch(e) {}
  var t = themes[name] || themes['solarized-light'];
  var r = document.documentElement;
  r.style.setProperty('--bg', t.bg);
  r.style.setProperty('--fg', t.fg);
  r.style.setProperty('--header-bg', t.headerBg);
  r.style.setProperty('--border', t.border);
  r.style.setProperty('--text-secondary', t.textSecondary);
  r.style.setProperty('--accent', t.accent);
  r.style.setProperty('--selected-bg', t.selectedBg);
  r.style.setProperty('--error', t.error);
})();
</script>`;

const SETUP_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>swarmie — Setup</title>
  <style>${PAGE_STYLE}</style>
  ${THEME_SCRIPT}
</head>
<body>
  <div class="card">
    <h1>swarmie</h1>
    <p class="subtitle">Set a password to protect your terminal. Enter the setup key printed in the server terminal.</p>
    <form id="form">
      <label for="setup-key">Setup key</label>
      <input type="password" id="setup-key" autocomplete="off" required>
      <label for="password">Password</label>
      <input type="password" id="password" name="password" placeholder="Enter password (min 12 chars)" autofocus required>
      <label for="confirm">Confirm password</label>
      <input type="password" id="confirm" name="confirm" placeholder="Confirm password" required>
      <button type="submit">Set Password</button>
      <div class="error" id="error"></div>
    </form>
  </div>
  <script>
    document.getElementById('form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('error');
      const password = document.getElementById('password').value;
      const confirm = document.getElementById('confirm').value;
      if (password.length < 12) {
        errEl.textContent = 'Password must be at least 12 characters';
        errEl.style.display = 'block';
        return;
      }
      if (password !== confirm) {
        errEl.textContent = 'Passwords do not match';
        errEl.style.display = 'block';
        return;
      }
      const res = await fetch('/api/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password, setupKey: document.getElementById('setup-key').value }),
      });
      if (res.ok) {
        window.location.href = '/';
      } else {
        const data = await res.json();
        errEl.textContent = data.error || 'Setup failed';
        errEl.style.display = 'block';
      }
    });
  </script>
</body>
</html>`;

const LOGIN_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>swarmie — Login</title>
  <style>${PAGE_STYLE}</style>
  ${THEME_SCRIPT}
</head>
<body>
  <div class="card">
    <h1>swarmie</h1>
    <form id="form">
      <label for="password">Password</label>
      <input type="password" id="password" name="password" autofocus required>
      <button type="submit">Login</button>
      <div class="error" id="error">Incorrect password</div>
    </form>
  </div>
  <script>
    document.getElementById('form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const password = document.getElementById('password').value;
      const res = await fetch('/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      if (res.ok) {
        window.location.href = '/';
      } else {
        document.getElementById('error').textContent = (await res.json()).error || 'Login failed';
        document.getElementById('error').style.display = 'block';
      }
    });
  </script>
</body>
</html>`;

const CHANGE_PASSWORD_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>swarmie — Change Password</title>
  <style>${PAGE_STYLE}</style>
  ${THEME_SCRIPT}
</head>
<body>
  <div class="card">
    <h1>swarmie</h1>
    <p class="subtitle">Change your password</p>
    <form id="form">
      <label for="current">Current password</label>
      <input type="password" id="current" name="current" autofocus required>
      <label for="password">New password</label>
      <input type="password" id="password" name="password" placeholder="Min 12 characters" required>
      <label for="confirm">Confirm new password</label>
      <input type="password" id="confirm" name="confirm" required>
      <button type="submit">Change Password</button>
      <div class="error" id="error"></div>
      <div class="success" id="success" style="color:var(--accent);font-size:0.875rem;margin-top:0.75rem;text-align:center;display:none;">Password changed successfully</div>
    </form>
  </div>
  <script>
    document.getElementById('form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('error');
      const successEl = document.getElementById('success');
      errEl.style.display = 'none';
      successEl.style.display = 'none';
      const current = document.getElementById('current').value;
      const password = document.getElementById('password').value;
      const confirm = document.getElementById('confirm').value;
      if (password.length < 12) {
        errEl.textContent = 'New password must be at least 12 characters';
        errEl.style.display = 'block';
        return;
      }
      if (password !== confirm) {
        errEl.textContent = 'Passwords do not match';
        errEl.style.display = 'block';
        return;
      }
      const res = await fetch('/api/auth/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ current, password }),
      });
      if (res.ok) {
        successEl.style.display = 'block';
        document.getElementById('form').reset();
      } else {
        const data = await res.json();
        errEl.textContent = data.error || 'Failed to change password';
        errEl.style.display = 'block';
      }
    });
  </script>
</body>
</html>`;

function sendHtmlRedirect(reply: FastifyReply, location: '/login' | '/setup'): void {
  reply
    .code(302)
    .header('Location', location)
    .type('text/html; charset=utf-8')
    .send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="refresh" content="0; url=${location}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Redirecting</title>
</head>
<body>
  <p>Redirecting to <a href="${location}">${location}</a>.</p>
</body>
</html>`);
}

export interface AuthOptions {
  /** Explicit opt-in for an encrypted VPN or other externally protected HTTP link. */
  allowInsecureHttp?: boolean;
  /** Accepts a session's own token, for /api/agent/ only. */
  authorizeAgent?: (request: FastifyRequest) => boolean;
}

export interface AuthHandle {
  bindSocket(request: FastifyRequest, socket: WebSocket): boolean;
  isAuthorized(request: FastifyRequest): boolean;
}

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 256;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPT_ADDRESSES = 1024;

function sameOrigin(request: FastifyRequest): boolean {
  const origin = request.headers.origin;
  if (!origin) return request.headers['sec-fetch-site'] !== 'cross-site';
  try {
    const parsed = new URL(origin);
    return parsed.origin === origin && origin === new URL(`${request.protocol}://${request.host}`).origin;
  } catch {
    return false;
  }
}

function isLoopback(ip: string): boolean {
  return ip === '::1' || /^(?:127\.|::ffff:127\.)/.test(ip);
}

export async function setupAuth(app: FastifyInstance, cliPassword?: string, options: AuthOptions = {}): Promise<AuthHandle> {
  if (cliPassword !== undefined && !isNewPassword(cliPassword)) {
    throw new Error('CLI password must contain at least 12 characters and at most 1024 bytes');
  }
  let storedHash = loadConfig().passwordHash;
  let passwordHash = cliPassword !== undefined ? await hashPassword(cliPassword) : storedHash;
  if (passwordHash !== undefined && !isPasswordHash(passwordHash)) {
    throw new Error('Invalid stored password hash; refusing to reset authentication');
  }
  let setupKey = passwordHash ? undefined : randomBytes(24).toString('hex');
  if (setupKey) console.error(`[swarmie] Initial setup key: ${setupKey} (enter it on /setup)`);
  let setupPending = false;
  let activeVerifications = 0;
  let globalAttempts = { count: 0, resetAt: 0 };
  const attempts = new Map<string, { count: number; resetAt: number }>();
  const sessions = new Map<string, { expiresAt: number; sockets: Set<WebSocket>; timer: ReturnType<typeof setTimeout> }>();
  const requestTokens = new WeakMap<FastifyRequest, string>();

  const revoke = (token: string) => {
    const session = sessions.get(token);
    if (!session) return;
    sessions.delete(token);
    clearTimeout(session.timer);
    for (const socket of session.sockets) {
      socket.close(4001, 'Authentication expired; sign in again');
      const timer = setTimeout(() => socket.terminate(), 1000);
      timer.unref();
      socket.once('close', () => clearTimeout(timer));
    }
  };
  const validToken = (token: string | undefined): token is string => {
    if (!refreshPassword()) return false;
    if (!token) return false;
    const session = sessions.get(token);
    if (!session) return false;
    if (session.expiresAt <= Date.now()) { revoke(token); return false; }
    return true;
  };
  // Check on requests and incoming WS messages; poll as well to close idle sockets.
  // A missing/corrupt credential file after setup must never reopen setup or keep
  // an old login alive. CLI overrides also yield to subsequent shared changes.
  const refreshPassword = (): boolean => {
    try {
      const next = loadConfig().passwordHash;
      if ((next !== undefined && !isPasswordHash(next)) || (storedHash !== undefined && next === undefined)) {
        throw new Error('Invalid shared credentials');
      }
      if (next !== storedHash) {
        storedHash = next;
        passwordHash = next;
        setupKey = undefined;
        for (const token of sessions.keys()) revoke(token);
      }
      return true;
    } catch {
      for (const token of sessions.keys()) revoke(token);
      return false;
    }
  };
  const refreshTimer = setInterval(refreshPassword, 500);
  refreshTimer.unref();
  const issueSession = (request: FastifyRequest, reply: FastifyReply) => {
    if (sessions.size >= MAX_SESSIONS) revoke(sessions.keys().next().value!);
    const token = randomBytes(32).toString('hex');
    const expiresAt = Date.now() + SESSION_TTL_MS;
    const timer = setTimeout(() => revoke(token), SESSION_TTL_MS);
    timer.unref();
    sessions.set(token, { expiresAt, sockets: new Set(), timer });
    // Remote dashboards authenticate explicitly; they must never set/use ambient cookies.
    if (sameOrigin(request)) {
      reply.header('Set-Cookie', `${COOKIE_NAME}=${token}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}${request.protocol === 'https' ? '; Secure' : ''}`);
    }
    return { ok: true, token, expiresAt };
  };
  const persistPassword = (hash: string): boolean => {
    if (!replacePasswordHash(storedHash, hash)) { refreshPassword(); return false; }
    storedHash = hash;
    passwordHash = hash;
    return true;
  };
  const limited = (request: FastifyRequest, reply: FastifyReply): boolean => {
    const now = Date.now();
    for (const [ip, entry] of attempts) if (entry.resetAt <= now) attempts.delete(ip);
    if (globalAttempts.resetAt <= now) globalAttempts = { count: 0, resetAt: now + 60_000 };
    let entry = attempts.get(request.ip);
    if (!entry && attempts.size < MAX_ATTEMPT_ADDRESSES) {
      entry = { count: 0, resetAt: now + ATTEMPT_WINDOW_MS };
      attempts.set(request.ip, entry);
    }
    if (!entry || entry.count >= 10 || globalAttempts.count >= 100 || activeVerifications >= 4) {
      const resetAt = entry?.count && entry.count >= 10 ? entry.resetAt : globalAttempts.resetAt;
      reply.code(429).header('Retry-After', Math.max(1, Math.ceil((resetAt - now) / 1000)))
        .send({ error: 'Too many authentication attempts. Try again later.' });
      return true;
    }
    entry.count++;
    globalAttempts.count++;
    return false;
  };
  const invalidPassword = (request: FastifyRequest, reply: FastifyReply) => {
    const requestId = resolveRequestId(request);
    logObservabilityEvent('auth.login.failed', { level: 'warn', requestId, sessionId: null, errorCode: 'AUTH_INVALID_PASSWORD' });
    return reply.code(401).send({ error: 'Invalid password', request_id: requestId, session_id: null, error_code: 'AUTH_INVALID_PASSWORD' });
  };
  const publicPaths = new Set(['/login', '/setup', '/api/auth', '/api/auth/setup', '/favicon.ico']);

  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?')[0];
    reply.header('Referrer-Policy', 'no-referrer').header('X-Content-Type-Options', 'nosniff')
      .header('X-Frame-Options', 'DENY').header('Content-Security-Policy', "frame-ancestors 'none'");
    if (path.startsWith('/api/') || publicPaths.has(path) || path === '/change-password') {
      reply.header('Cache-Control', 'no-store');
    }
    if (request.method === 'OPTIONS') return;
    if (!refreshPassword()) return reply.code(503).send({ error: 'Authentication configuration unavailable' });
    // Forwarded headers are ignored unless createServer explicitly trusts a local proxy.
    if (request.protocol !== 'https' && !isLoopback(request.ip) && !options.allowInsecureHttp) {
      return reply.code(403).send({ error: 'Remote access requires HTTPS. Use an HTTPS proxy or an SSH tunnel. For an encrypted VPN, explicitly set SWARMIE_ALLOW_INSECURE_HTTP=1.' });
    }
    // Login accepts a password from remote dashboards, never an ambient cookie.
    if (path === '/api/auth' && request.method === 'POST' && !sameOrigin(request)
        && !request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
      return reply.code(403).send({ error: 'Cross-origin login requires JSON' });
    }
    if (publicPaths.has(path)) return;

    const bearer = request.headers.authorization?.startsWith('Bearer ') ? request.headers.authorization.slice(7) : undefined;
    const protocol = path === '/ws' ? parseWebSocketProtocolToken(request.headers['sec-websocket-protocol']) ?? undefined : undefined;
    const cookie = sameOrigin(request) ? parseCookies(request.headers.cookie)[COOKIE_NAME] : undefined;
    const token = [bearer, protocol, cookie].find(validToken);
    if (token) { requestTokens.set(request, token); return; }

    if (path.startsWith('/api/agent/') && options.authorizeAgent?.(request)) return;

    if (path.startsWith('/api/') || path === '/ws') {
      const requestId = resolveRequestId(request);
      const errorCode = passwordHash ? 'AUTH_UNAUTHORIZED' : 'AUTH_PASSWORD_NOT_CONFIGURED';
      logObservabilityEvent('auth.failed', { level: 'warn', requestId, sessionId: null, errorCode, details: { path, method: request.method } });
      return reply.code(401).send({ error: passwordHash ? 'Unauthorized' : 'Password not configured. Visit /setup first.', request_id: requestId, session_id: null, error_code: errorCode });
    }
    sendHtmlRedirect(reply, passwordHash ? '/login' : '/setup');
  });

  app.get('/setup', async (_request, reply) => {
    if (passwordHash) return sendHtmlRedirect(reply, '/login');
    return reply.type('text/html').send(SETUP_HTML);
  });
  app.post('/api/auth/setup', { bodyLimit: 4096 }, async (request, reply) => {
    if (passwordHash || setupPending) return reply.code(403).send({ error: 'Password already set or setup in progress' });
    if (!sameOrigin(request)) return reply.code(403).send({ error: 'Setup requires the same origin' });
    if (limited(request, reply)) return;
    const body = request.body as { password?: unknown; setupKey?: unknown } | null;
    if (!setupKey || body?.setupKey !== setupKey) return reply.code(403).send({ error: 'Invalid setup key. Check the server terminal.' });
    if (!isNewPassword(body.password)) return reply.code(400).send({ error: 'Password must contain at least 12 characters and at most 1024 bytes' });
    setupPending = true;
    activeVerifications++;
    try {
      const hash = await hashPassword(body.password);
      if (!refreshPassword() || passwordHash || !persistPassword(hash)) {
        return reply.code(409).send({ error: 'Authentication changed. Reload and sign in again.' });
      }
      setupKey = undefined;
      return issueSession(request, reply);
    } finally { setupPending = false; activeVerifications--; }
  });
  app.get('/login', async (_request, reply) => {
    if (!passwordHash) return sendHtmlRedirect(reply, '/setup');
    return reply.type('text/html').send(LOGIN_HTML);
  });
  app.post('/api/auth', { bodyLimit: 4096 }, async (request, reply) => {
    if (limited(request, reply)) return;
    const originalHash = passwordHash;
    if (!originalHash) return reply.code(400).send({ error: 'No password configured' });
    const body = request.body as { password?: unknown } | null;
    activeVerifications++;
    try {
      if (!await verifyPassword(body?.password, originalHash) || !refreshPassword() || passwordHash !== originalHash) return invalidPassword(request, reply);
      if (isLegacyHash(originalHash)) {
        const upgraded = await hashPassword(body!.password as string);
        if (!refreshPassword() || passwordHash !== originalHash || !persistPassword(upgraded)) return invalidPassword(request, reply);
      }
      return issueSession(request, reply);
    } finally { activeVerifications--; }
  });
  app.get('/change-password', async (_request, reply) => reply.type('text/html').send(CHANGE_PASSWORD_HTML));
  app.post('/api/auth/change-password', { bodyLimit: 4096 }, async (request, reply) => {
    if (limited(request, reply)) return;
    const body = request.body as { current?: unknown; password?: unknown } | null;
    const originalHash = passwordHash!;
    activeVerifications++;
    try {
      if (!await verifyPassword(body?.current, originalHash) || !refreshPassword() || passwordHash !== originalHash) return invalidPassword(request, reply);
      if (!isNewPassword(body?.password)) return reply.code(400).send({ error: 'Password must contain at least 12 characters and at most 1024 bytes' });
      const nextHash = await hashPassword(body.password);
      if (!refreshPassword() || passwordHash !== originalHash || !persistPassword(nextHash)) return invalidPassword(request, reply);
      for (const token of sessions.keys()) revoke(token);
      return issueSession(request, reply);
    } finally { activeVerifications--; }
  });
  app.post('/api/auth/logout', async (request, reply) => {
    revoke(requestTokens.get(request)!);
    if (sameOrigin(request)) reply.header('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0${request.protocol === 'https' ? '; Secure' : ''}`);
    return { ok: true };
  });
  app.addHook('onClose', async () => {
    clearInterval(refreshTimer);
    for (const session of sessions.values()) {
      clearTimeout(session.timer);
      for (const socket of session.sockets) socket.terminate();
    }
    sessions.clear();
  });
  return {
    isAuthorized: (request) => validToken(requestTokens.get(request)),
    bindSocket: (request, socket) => {
      const token = requestTokens.get(request);
      if (!validToken(token)) { socket.close(4001, 'Authentication expired'); return false; }
      const session = sessions.get(token)!;
      session.sockets.add(socket);
      socket.once('close', () => session.sockets.delete(socket));
      return true;
    },
  };
}
