/** Sign-ins survive a restart, and nothing that was revoked, expired or made with an old password comes back. */
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SavedSignIns } from '../src/web/saved-sign-ins.js';

const TTL = 24 * 3600_000;
const token = 'a'.repeat(64);
const record = { ip: '127.0.0.1', ua: 'x', createdAt: 1, method: 'basic' as const, username: 'ana' };
let dir: string;
let file: string;
const start = (credential = 'admin:one') => new SavedSignIns(TTL, file, credential);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'conclavehub-signins-'));
  file = join(dir, 'sign-ins.json');
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

it('comes back after a restart, and the file cannot be used to sign in', () => {
  const before = start();
  before.set(token, record);
  before.dispose();
  const text = readFileSync(file, 'utf8');
  expect(text).not.toContain(token);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const after = start();
  const stored = JSON.parse(text).sessions[0].hash as string;
  expect(after.get(stored)).toBeUndefined();
  expect(after.get('restored:' + stored)).toBeUndefined();
  expect(after.has('b'.repeat(64))).toBe(false);
  expect(after.get(token)?.username).toBe('ana');
  after.dispose();
});

it('a revoked sign-in stays revoked, also when it was not used since the restart', () => {
  const before = start();
  before.set(token, record);
  before.dispose();
  const after = start();
  for (const [key, r] of after) if (r.username === 'ana') after.delete(key);
  expect(after.get(token)).toBeUndefined();
  after.dispose();
  expect(start().get(token)).toBeUndefined();
});

it('a new password or an old age ends it', () => {
  const before = start();
  before.set(token, record);
  before.dispose();
  const other = start('admin:two');
  expect(other.get(token)).toBeUndefined();
  rmSync(file);
  const again = start();
  again.set(token, record);
  again.dispose();
  vi.useFakeTimers({ now: Date.now() + TTL + 1000 });
  expect(start().get(token)).toBeUndefined();
});
