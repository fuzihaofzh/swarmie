import { expect, it } from 'vitest';
import { normalizeServerAddress } from '../src/web/serverAddress';

it('defaults remote addresses to TLS while preserving explicit VPN/SSH addresses', () => {
  expect(normalizeServerAddress('worker.example:3200')).toBe('https://worker.example:3200');
  expect(normalizeServerAddress('localhost:3200')).toBe('http://localhost:3200');
  expect(normalizeServerAddress('localhost:443')).toBe('http://localhost:443');
  expect(normalizeServerAddress('[::1]:3200')).toBe('http://[::1]:3200');
  expect(normalizeServerAddress('http://100.64.0.1:3200/')).toBe('http://100.64.0.1:3200');
  for (const value of ['javascript://example', 'https://user:password@example', 'https://example/path', 'https://example?token=x']) {
    expect(() => normalizeServerAddress(value)).toThrow();
  }
});
