import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

// Never read/change a developer's real password or recordings while testing.
const configDir = mkdtempSync(join(tmpdir(), 'swarmie-test-'));
process.env.SWARMIE_CONFIG_DIR = configDir;
afterAll(() => rmSync(configDir, { recursive: true, force: true }));
