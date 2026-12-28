import { describe, expect, it } from 'vitest';
import {
  MDNS_SERVICE,
  buildMdnsAnnouncement,
  encodeDnsName,
  parseMdnsQuestions,
  sanitizeDnsLabel,
} from '../src/web/mdns-advertiser.js';

describe('mdns-advertiser', () => {
  it('encodes DNS names and parses uncompressed and compressed questions safely', () => {
    const encoded = encodeDnsName(MDNS_SERVICE);
    expect(encoded[0]).toBe('_conclavehub'.length);
    expect(encoded[encoded.length - 1]).toBe(0);

    const header = Buffer.alloc(12);
    header.writeUInt16BE(1, 4); // 1 question
    const qtail = Buffer.alloc(4);
    qtail.writeUInt16BE(12, 0); // PTR
    qtail.writeUInt16BE(1, 2); // IN
    const query = Buffer.concat([header, encoded, qtail]);

    expect(parseMdnsQuestions(query)).toEqual([{ name: MDNS_SERVICE, qtype: 12 }]);

    // Self-referential pointer must not infinite loop.
    const badHeader = Buffer.alloc(12);
    badHeader.writeUInt16BE(1, 4);
    const bad = Buffer.concat([badHeader, Buffer.from([0xc0, 0x0c, 0x00, 0x0c, 0x00, 0x01])]);
    expect(() => parseMdnsQuestions(bad)).not.toThrow();
  });

  it('builds valid PTR/SRV/TXT/A announcements and ttl=0 goodbye packets', () => {
    const packet = buildMdnsAnnouncement({
      instanceName: 'Studio Box!',
      hostName: 'studio.local',
      port: 3156,
      ipv4s: ['192.168.1.42'],
      https: true,
      basePath: '/hub',
      version: '1.52.0',
      ttl: 120,
    });
    expect(packet.readUInt16BE(2)).toBe(0x8400);
    expect(packet.readUInt16BE(6)).toBe(4); // PTR + SRV + TXT + A
    expect(packet.includes(Buffer.from('https=1'))).toBe(true);
    expect(packet.includes(Buffer.from('path=/hub'))).toBe(true);
    expect(packet.includes(Buffer.from([192, 168, 1, 42]))).toBe(true);

    const portBytes = Buffer.alloc(2);
    portBytes.writeUInt16BE(3156, 0);
    expect(packet.includes(portBytes)).toBe(true);

    const goodbye = buildMdnsAnnouncement({
      instanceName: 'studio',
      hostName: 'studio',
      port: 3155,
      ipv4s: ['10.0.0.5'],
      https: false,
      basePath: '/',
      version: '1.52.0',
      ttl: 0,
    });
    expect(goodbye.readUInt16BE(6)).toBe(4);
    expect(sanitizeDnsLabel('My Host / 01!')).toBe('My-Host-01');
  });
});
