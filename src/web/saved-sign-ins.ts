/**
 * @fileoverview Browser sign-ins that survive a server restart. In memory they are keyed by the cookie's token as before;
 * the file holds only a hash of each token, so reading it signs nobody in.
 */
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { StaleExpirationMap } from '../utils/index.js';
import type { AuthSessionRecord } from './ports/auth-port.js';

/** Key of an entry read from the file whose token we have not seen yet. Never valid as a cookie. */
const RESTORED = 'restored:';
/** How long a sign-in in use may go before its new expiry reaches the file. */
const RESAVE_MS = 5 * 60_000;

interface SavedFile {
  salt: string;
  login: string;
  sessions: Array<{ hash: string; until: number; record: AuthSessionRecord }>;
}

export class SavedSignIns extends StaleExpirationMap<string, AuthSessionRecord> {
  private readonly until = new Map<string, number>();
  private salt = randomBytes(16).toString('hex');
  private login = '';
  private savedAt = 0;

  /** `credential`: what these sign-ins were made with. When it differs from the file's (a new password), none come back. */
  constructor(
    ttlMs: number,
    private readonly file: string,
    credential: string
  ) {
    super({ ttlMs, refreshOnGet: true });
    let saved: SavedFile | undefined;
    try {
      saved = JSON.parse(readFileSync(file, 'utf8')) as SavedFile;
      this.salt = saved.salt;
    } catch {
      /* none yet, or unreadable: everyone signs in again */
    }
    this.login = scryptSync(credential, this.salt, 32).toString('hex');
    if (saved?.login !== this.login || !Array.isArray(saved.sessions)) return;
    for (const s of saved.sessions) {
      if (!(s.until > Date.now())) continue;
      this.until.set(RESTORED + s.hash, s.until);
      super.set(RESTORED + s.hash, s.record);
    }
  }

  override get(token: string): AuthSessionRecord | undefined {
    if (!this.claim(token)) return undefined;
    const record = super.get(token);
    if (record && Date.now() - this.savedAt > RESAVE_MS) this.save();
    return record;
  }

  override has(token: string): boolean {
    return this.claim(token) && super.has(token);
  }

  override peek(token: string): AuthSessionRecord | undefined {
    return this.claim(token) ? super.peek(token) : undefined;
  }

  override set(token: string, record: AuthSessionRecord): this {
    super.set(token, record);
    this.save();
    return this;
  }

  override delete(token: string): boolean {
    this.claim(token);
    this.until.delete(token);
    const removed = super.delete(token);
    if (removed) this.save();
    return removed;
  }

  override clear(): void {
    super.clear();
    this.until.clear();
    this.save();
  }

  override dispose(): void {
    if (!this.isDisposed) this.save();
    super.dispose();
  }

  /** Moves a restored entry under its token on first use. False for a key that can never be a cookie's. */
  private claim(token: string): boolean {
    if (token.startsWith(RESTORED)) return false;
    if (super.has(token)) return true;
    const key = RESTORED + hash(token);
    const until = this.until.get(key);
    if (until === undefined) return true;
    const record = until > Date.now() ? super.peek(key) : undefined;
    this.until.delete(key);
    super.delete(key);
    if (record) super.set(token, record);
    return true;
  }

  private save(): void {
    this.savedAt = Date.now();
    const sessions = [...this].map(([key, record]) => ({
      hash: key.startsWith(RESTORED) ? key.slice(RESTORED.length) : hash(key),
      until: this.until.get(key) ?? Date.now() + (this.getRemainingTtl(key) ?? 0),
      record,
    }));
    try {
      writeFileSync(this.file + '.tmp', JSON.stringify({ salt: this.salt, login: this.login, sessions }), {
        mode: 0o600,
      });
      renameSync(this.file + '.tmp', this.file);
    } catch (err) {
      console.warn('[auth] Could not save the sign-ins; a restart will ask everyone to sign in again:', err);
    }
  }
}

const hash = (token: string): string => createHash('sha256').update(token).digest('hex');
