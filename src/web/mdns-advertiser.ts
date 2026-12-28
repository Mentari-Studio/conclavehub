/**
 * @fileoverview Zero-dependency RFC 6762/6763 mDNS responder for LAN discovery (`_conclavehub._tcp.local`).
 *
 * Advertises only non-loopback servers so Android and Desktop clients can discover
 * custom ports, HTTPS, and base paths on the local network without typing an IP address.
 * Set `CONCLAVEHUB_MDNS=0` to disable advertising.
 */

import dgram from 'node:dgram';
import { hostname, networkInterfaces } from 'node:os';

export const MDNS_ADDR = '224.0.0.251';
export const MDNS_PORT = 5353;
export const MDNS_SERVICE = '_conclavehub._tcp.local';
const DNSSD_META = '_services._dns-sd._udp.local';

const TYPE_A = 1;
const TYPE_PTR = 12;
const TYPE_TXT = 16;
const TYPE_SRV = 33;
const CLASS_IN = 1;
const CLASS_IN_FLUSH = 0x8001;

export interface MdnsQuestion {
  name: string;
  qtype: number;
}

export interface MdnsAnnouncementOptions {
  instanceName: string;
  hostName: string;
  port: number;
  ipv4s: string[];
  https: boolean;
  basePath: string;
  version: string;
  ttl?: number;
}

export function encodeDnsName(name: string): Buffer {
  const labels = name
    .replace(/\.+$/, '')
    .split('.')
    .filter(Boolean);
  const parts: Buffer[] = [];
  for (const label of labels) {
    const raw = Buffer.from(label, 'utf8');
    const clipped = raw.length > 63 ? raw.subarray(0, 63) : raw;
    parts.push(Buffer.from([clipped.length]), clipped);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

function readDnsName(packet: Buffer, startOffset: number): { name: string; nextOffset: number } | null {
  const labels: string[] = [];
  let offset = startOffset;
  let nextOffset = startOffset;
  let jumped = false;
  let steps = 0;

  while (offset < packet.length && steps < 64) {
    steps++;
    const len = packet[offset];
    if (len === 0) {
      if (!jumped) nextOffset = offset + 1;
      return { name: labels.join('.').toLowerCase(), nextOffset };
    }
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= packet.length) return null;
      const ptr = ((len & 0x3f) << 8) | packet[offset + 1];
      if (!jumped) {
        nextOffset = offset + 2;
        jumped = true;
      }
      if (ptr >= packet.length) return null;
      offset = ptr;
      continue;
    }
    if (len > 63 || offset + 1 + len > packet.length) return null;
    labels.push(packet.subarray(offset + 1, offset + 1 + len).toString('utf8'));
    offset += 1 + len;
    if (!jumped) nextOffset = offset;
  }
  return null;
}

export function parseMdnsQuestions(packet: Buffer): MdnsQuestion[] {
  if (packet.length < 12) return [];
  const qdcount = packet.readUInt16BE(4);
  const out: MdnsQuestion[] = [];
  let offset = 12;
  for (let i = 0; i < qdcount; i++) {
    const parsed = readDnsName(packet, offset);
    if (!parsed || parsed.nextOffset + 4 > packet.length) break;
    const qtype = packet.readUInt16BE(parsed.nextOffset);
    offset = parsed.nextOffset + 4;
    out.push({ name: parsed.name, qtype });
  }
  return out;
}

function encodeRecord(name: string, type: number, cls: number, ttl: number, rdata: Buffer): Buffer {
  const head = Buffer.alloc(10);
  head.writeUInt16BE(type, 0);
  head.writeUInt16BE(cls, 2);
  head.writeUInt32BE(ttl, 4);
  head.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([encodeDnsName(name), head, rdata]);
}

function encodeTxt(entries: string[]): Buffer {
  const bufs = entries.map((entry) => {
    const raw = Buffer.from(entry, 'utf8');
    const clipped = raw.length > 255 ? raw.subarray(0, 255) : raw;
    return Buffer.concat([Buffer.from([clipped.length]), clipped]);
  });
  return bufs.length ? Buffer.concat(bufs) : Buffer.from([0]);
}

function ipv4ToBytes(ip: string): Buffer | null {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return Buffer.from(parts);
}

export function sanitizeDnsLabel(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return (cleaned || 'conclavehub').slice(0, 48);
}

export function buildMdnsAnnouncement(opts: MdnsAnnouncementOptions): Buffer {
  const ttl = opts.ttl ?? 120;
  const instanceFqdn = `${sanitizeDnsLabel(opts.instanceName)}.${MDNS_SERVICE}`;
  const hostFqdn = `${sanitizeDnsLabel(opts.hostName)}.local`;

  const ptrRdata = encodeDnsName(instanceFqdn);
  const srvHead = Buffer.alloc(6);
  srvHead.writeUInt16BE(0, 0); // priority
  srvHead.writeUInt16BE(0, 2); // weight
  srvHead.writeUInt16BE(opts.port, 4);
  const srvRdata = Buffer.concat([srvHead, encodeDnsName(hostFqdn)]);
  const txtRdata = encodeTxt([
    `https=${opts.https ? '1' : '0'}`,
    `path=${opts.basePath || '/'}`,
    `ver=${opts.version || '1'}`,
  ]);

  const answers: Buffer[] = [
    encodeRecord(MDNS_SERVICE, TYPE_PTR, CLASS_IN, ttl, ptrRdata),
    encodeRecord(instanceFqdn, TYPE_SRV, CLASS_IN_FLUSH, ttl, srvRdata),
    encodeRecord(instanceFqdn, TYPE_TXT, CLASS_IN_FLUSH, ttl, txtRdata),
  ];
  for (const ip of opts.ipv4s) {
    const bytes = ipv4ToBytes(ip);
    if (bytes) answers.push(encodeRecord(hostFqdn, TYPE_A, CLASS_IN_FLUSH, ttl, bytes));
  }

  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0); // ID
  header.writeUInt16BE(0x8400, 2); // Response, Authoritative Answer
  header.writeUInt16BE(0, 4); // QDCOUNT
  header.writeUInt16BE(answers.length, 6); // ANCOUNT
  header.writeUInt16BE(0, 8); // NSCOUNT
  header.writeUInt16BE(0, 10); // ARCOUNT
  return Buffer.concat([header, ...answers]);
}

function isLoopbackBind(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === '127.0.0.1' || h === '::1' || h === 'localhost';
}

function localLanIpv4s(): string[] {
  const out = new Set<string>();
  const nets = networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const info of list ?? []) {
      if (info.family === 'IPv4' && !info.internal && info.address) out.add(info.address);
    }
  }
  return [...out];
}

export class MdnsAdvertiser {
  private socket: dgram.Socket | null = null;
  private readonly instanceName: string;
  private readonly hostName: string;
  private readonly instanceFqdn: string;

  constructor(
    private readonly opts: {
      bindHost: string;
      port: number;
      https: boolean;
      basePath: string;
      version: string;
      instanceName?: string;
    }
  ) {
    const shortHost = hostname().split('.')[0] || 'conclavehub';
    this.hostName = sanitizeDnsLabel(shortHost);
    this.instanceName = sanitizeDnsLabel(opts.instanceName || `conclavehub-${shortHost}-${opts.port}`);
    this.instanceFqdn = `${this.instanceName}.${MDNS_SERVICE}`.toLowerCase();
  }

  start(): void {
    if (process.env.CONCLAVEHUB_MDNS === '0' || isLoopbackBind(this.opts.bindHost)) return;
    if (this.socket) return;

    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    sock.on('error', (err) => {
      console.warn(`[mDNS] Disabled: ${err.message}`);
      try {
        sock.close();
      } catch {
        /* already closed */
      }
      if (this.socket === sock) this.socket = null;
    });

    sock.on('message', (msg) => {
      const questions = parseMdnsQuestions(msg);
      const wantsUs = questions.some(
        (q) =>
          q.name === MDNS_SERVICE ||
          q.name === this.instanceFqdn ||
          (q.name === DNSSD_META && (q.qtype === TYPE_PTR || q.qtype === 255))
      );
      if (!wantsUs) return;
      this.sendAnnouncement(120);
    });

    sock.bind(MDNS_PORT, () => {
      try {
        sock.addMembership(MDNS_ADDR);
        sock.setMulticastTTL(255);
      } catch (err) {
        console.warn(`[mDNS] Could not join multicast group: ${(err as Error).message}`);
      }
      this.sendAnnouncement(120);
    });

    this.socket = sock;
  }

  private sendAnnouncement(ttl: number): void {
    if (!this.socket) return;
    const ipv4s = localLanIpv4s();
    if (!ipv4s.length) return;
    const packet = buildMdnsAnnouncement({
      instanceName: this.instanceName,
      hostName: this.hostName,
      port: this.opts.port,
      ipv4s,
      https: this.opts.https,
      basePath: this.opts.basePath,
      version: this.opts.version,
      ttl,
    });
    try {
      this.socket.send(packet, MDNS_PORT, MDNS_ADDR);
    } catch {
      /* best-effort multicast send */
    }
  }

  stop(): void {
    if (!this.socket) return;
    try {
      this.sendAnnouncement(0);
    } catch {
      /* ignore goodbye failure */
    }
    const sock = this.socket;
    this.socket = null;
    try {
      sock.close();
    } catch {
      /* ignore close failure */
    }
  }
}
