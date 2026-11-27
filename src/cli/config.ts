import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync, renameSync, unlinkSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';

export interface SwarmieConfig {
  port: number;
  theme: string;
  defaultTool?: string;
  recordDir: string;
  passwordHash?: string;
}

const CONFIG_DIR = process.env.SWARMIE_CONFIG_DIR || join(homedir(), '.swarmie');
const CONFIG_FILE = join(CONFIG_DIR, 'config.json');

const DEFAULT_CONFIG: SwarmieConfig = {
  port: 3200,
  theme: 'dark',
  recordDir: join(CONFIG_DIR, 'recordings'),
};

export function ensureConfigDir(): string {
  if (!existsSync(CONFIG_DIR)) {
    mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  }
  if (process.platform !== 'win32') chmodSync(CONFIG_DIR, 0o700);
  return CONFIG_DIR;
}

export function loadConfig(): SwarmieConfig {
  ensureConfigDir();

  if (!existsSync(CONFIG_FILE)) {
    return { ...DEFAULT_CONFIG };
  }

  if (process.platform !== 'win32') chmodSync(CONFIG_FILE, 0o600);
  const parsed = JSON.parse(readFileSync(CONFIG_FILE, 'utf-8')) as Partial<SwarmieConfig>;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
      || (parsed.passwordHash !== undefined && typeof parsed.passwordHash !== 'string')) {
    throw new Error('Invalid Swarmie config; refusing to reset authentication');
  }
  return { ...DEFAULT_CONFIG, ...parsed };
}

export function saveConfig(config: SwarmieConfig): void {
  ensureConfigDir();
  const temporary = join(CONFIG_DIR, `.config-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, JSON.stringify(config, null, 2), { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
    renameSync(temporary, CONFIG_FILE);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

export function getConfigDir(): string {
  return CONFIG_DIR;
}

/** Compare and replace under a cross-process lock, including concurrent first setup. */
export function replacePasswordHash(expected: string | undefined, next: string): boolean {
  ensureConfigDir();
  const lockPath = join(CONFIG_DIR, 'password-update.lock');
  let fd: number;
  try {
    fd = openSync(lockPath, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  try {
    const config = loadConfig();
    if (config.passwordHash !== expected) return false;
    saveConfig({ ...config, passwordHash: next });
    return true;
  } finally {
    closeSync(fd);
    unlinkSync(lockPath);
  }
}

export function getSocketPath(port: number): string {
  if (process.platform === 'win32') {
    // Pipes are not filesystem entries. Namespace by user/config and port.
    const namespace = createHash('sha256').update(CONFIG_DIR.toLowerCase()).digest('hex').slice(0, 16);
    return `\\\\.\\pipe\\swarmie-${namespace}-${port}`;
  }
  return join(CONFIG_DIR, `server-${port}.sock`);
}

export function getLockPath(port: number): string {
  return join(CONFIG_DIR, `server-${port}.lock`);
}
