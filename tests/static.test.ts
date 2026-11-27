import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { getConfigDir } from '../src/cli/config.js';
import { setupAuth } from '../src/server/auth.js';
import { setupStatic } from '../src/server/static.js';

it('serves authenticated HTML and precompressed assets with the patched static plugin', async () => {
  const root = join(getConfigDir(), 'web');
  mkdirSync(join(root, 'assets'), { recursive: true });
  writeFileSync(join(root, 'index.html'), '<main>dashboard-fixture</main>');
  const asset = 'console.log("static-fixture")';
  writeFileSync(join(root, 'assets/main-abcdefgh.js'), asset);
  writeFileSync(join(root, 'assets/main-abcdefgh.js.br'), brotliCompressSync(Buffer.from(asset)));
  writeFileSync(join(getConfigDir(), 'private.txt'), 'outside-private-fixture');
  const app = Fastify();
  await setupAuth(app, 'static-test-password');
  await setupStatic(app, root);
  try {
    const login = await app.inject({ method: 'POST', url: '/api/auth', payload: { password: 'static-test-password' } });
    const headers = { authorization: `Bearer ${login.json().token}` };
    expect((await app.inject('/assets/main-abcdefgh.js')).statusCode).toBe(302);
    const page = await app.inject({ url: '/', headers });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('dashboard-fixture');
    expect(page.headers['cache-control']).toBe('no-cache');
    const compressed = await app.inject({ url: '/assets/main-abcdefgh.js', headers: { ...headers, 'accept-encoding': 'br' } });
    expect(compressed.statusCode).toBe(200);
    expect(compressed.headers['content-encoding']).toBe('br');
    expect(compressed.headers['cache-control']).toContain('immutable');
    expect(brotliDecompressSync(compressed.rawPayload).toString()).toBe(asset);
    for (const url of ['/..%2fprivate.txt', '/%2e%2e/private.txt', '/assets/../../private.txt', '/%zz']) {
      const response = await app.inject({ url, headers });
      expect(response.body).not.toContain('outside-private-fixture');
    }
  } finally { await app.close(); }
});
