/**
 * @fileoverview The certificate ConclaveHub makes for itself when it serves HTTPS.
 */
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, chmodSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { dataPath } from '../../config/instance.js';

/**
 * Get or generate a self-signed TLS certificate for HTTPS.
 * Certs are stored in ~/.conclavehub/certs/ and reused across restarts.
 */
export function getOrCreateSelfSignedCert(): { key: string; cert: string } {
  const certsDir = dataPath('certs');
  const keyPath = join(certsDir, 'server.key');
  const certPath = join(certsDir, 'server.crt');

  if (existsSync(keyPath) && existsSync(certPath)) {
    return {
      key: readFileSync(keyPath, 'utf-8'),
      cert: readFileSync(certPath, 'utf-8'),
    };
  }

  mkdirSync(certsDir, { recursive: true, mode: 0o700 });

  // Generate self-signed cert valid for 365 days, covering localhost and common LAN access patterns
  execSync(
    `openssl req -x509 -newkey rsa:2048 -nodes ` +
      `-keyout "${keyPath}" -out "${certPath}" ` +
      `-days 365 -subj "/CN=conclavehub" ` +
      `-addext "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:0.0.0.0"`,
    { stdio: 'pipe' }
  );

  // Restrict private key to owner-only (prevent other local users from reading it)
  chmodSync(keyPath, 0o600);

  return {
    key: readFileSync(keyPath, 'utf-8'),
    cert: readFileSync(certPath, 'utf-8'),
  };
}
