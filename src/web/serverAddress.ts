/** Explicit HTTP is supported for SSH tunnels/VPNs; bare remote hosts use TLS. */
export function normalizeServerAddress(value: string): string {
  const trimmed = value.trim();
  const candidate = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  if (!['http:', 'https:'].includes(candidate.protocol) || candidate.username || candidate.password
      || candidate.search || candidate.hash || candidate.pathname !== '/') {
    throw new Error('Enter an HTTP(S) server address without credentials, a path, or query parameters.');
  }
  if (!trimmed.includes('://') && (candidate.hostname === 'localhost' || candidate.hostname === '[::1]' || /^127\./.test(candidate.hostname))) {
    return new URL(`http://${trimmed}`).origin;
  }
  return candidate.origin;
}
