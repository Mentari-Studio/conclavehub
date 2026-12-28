//! Zero-dependency mDNS browser for `_conclavehub._tcp.local` on the LAN.

use std::collections::{HashMap, HashSet};
use std::net::{Ipv4Addr, SocketAddrV4, UdpSocket};
use std::time::{Duration, Instant};

use serde::Serialize;

pub const MDNS_ADDR: Ipv4Addr = Ipv4Addr::new(224, 0, 0, 251);
pub const MDNS_PORT: u16 = 5353;
pub const MDNS_SERVICE: &str = "_conclavehub._tcp.local";

const TYPE_A: u16 = 1;
const TYPE_PTR: u16 = 12;
const TYPE_TXT: u16 = 16;
const TYPE_SRV: u16 = 33;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredServer {
    pub url: String,
    pub name: String,
}

fn encode_dns_name(name: &str) -> Vec<u8> {
    let mut out = Vec::new();
    for label in name.trim_end_matches('.').split('.').filter(|s| !s.is_empty()) {
        let bytes = label.as_bytes();
        let len = bytes.len().min(63);
        out.push(len as u8);
        out.extend_from_slice(&bytes[..len]);
    }
    out.push(0);
    out
}

pub fn build_ptr_query(service: &str) -> Vec<u8> {
    let mut pkt = Vec::with_capacity(64);
    pkt.extend_from_slice(&[
        0, 0, // ID
        0, 0, // Flags
        0, 1, // QDCOUNT = 1
        0, 0, 0, 0, 0, 0,
    ]);
    pkt.extend_from_slice(&encode_dns_name(service));
    pkt.extend_from_slice(&TYPE_PTR.to_be_bytes());
    pkt.extend_from_slice(&1u16.to_be_bytes()); // CLASS IN (QM)
    pkt
}

fn read_dns_name(packet: &[u8], start: usize) -> Option<(String, usize)> {
    let mut labels = Vec::new();
    let mut off = start;
    let mut next_off = start;
    let mut jumped = false;
    let mut steps = 0;

    while off < packet.len() && steps < 64 {
        steps += 1;
        let len = packet[off] as usize;
        if len == 0 {
            if !jumped {
                next_off = off + 1;
            }
            return Some((labels.join(".").to_ascii_lowercase(), next_off));
        }
        if len & 0xc0 == 0xc0 {
            if off + 1 >= packet.len() {
                return None;
            }
            let ptr = ((len & 0x3f) << 8) | packet[off + 1] as usize;
            if !jumped {
                next_off = off + 2;
                jumped = true;
            }
            if ptr >= packet.len() {
                return None;
            }
            off = ptr;
            continue;
        }
        if len > 63 || off + 1 + len > packet.len() {
            return None;
        }
        labels.push(String::from_utf8_lossy(&packet[off + 1..off + 1 + len]).to_string());
        off += 1 + len;
        if !jumped {
            next_off = off;
        }
    }
    None
}

fn read_u16(packet: &[u8], off: usize) -> Option<u16> {
    let bytes: [u8; 2] = packet.get(off..off + 2)?.try_into().ok()?;
    Some(u16::from_be_bytes(bytes))
}

fn parse_txt(rdata: &[u8]) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let mut i = 0;
    while i < rdata.len() {
        let len = rdata[i] as usize;
        i += 1;
        if i + len > rdata.len() {
            break;
        }
        let item = String::from_utf8_lossy(&rdata[i..i + len]);
        i += len;
        if let Some((k, v)) = item.split_once('=') {
            map.insert(k.to_ascii_lowercase(), v.to_string());
        }
    }
    map
}

pub fn parse_mdns_response(packet: &[u8]) -> Vec<DiscoveredServer> {
    if packet.len() < 12 {
        return Vec::new();
    }
    let flags = read_u16(packet, 2).unwrap_or(0);
    if flags & 0x8000 == 0 {
        return Vec::new(); // query, not response
    }
    let qdcount = read_u16(packet, 4).unwrap_or(0) as usize;
    let ancount = read_u16(packet, 6).unwrap_or(0) as usize;
    let nscount = read_u16(packet, 8).unwrap_or(0) as usize;
    let arcount = read_u16(packet, 10).unwrap_or(0) as usize;
    let mut off = 12;

    for _ in 0..qdcount {
        let Some((_, next)) = read_dns_name(packet, off) else {
            return Vec::new();
        };
        off = next.saturating_add(4);
    }

    let mut instances: HashSet<String> = HashSet::new();
    let mut srvs: HashMap<String, (String, u16)> = HashMap::new();
    let mut txts: HashMap<String, HashMap<String, String>> = HashMap::new();
    let mut addrs: HashMap<String, Vec<Ipv4Addr>> = HashMap::new();

    let total = ancount + nscount + arcount;
    for _ in 0..total {
        let Some((name, after_name)) = read_dns_name(packet, off) else {
            break;
        };
        let (Some(rtype), Some(rdlen)) = (read_u16(packet, after_name), read_u16(packet, after_name + 8)) else {
            break;
        };
        let rdata_start = after_name + 10;
        let rdata_end = rdata_start + rdlen as usize;
        if rdata_end > packet.len() {
            break;
        }
        let rdata = &packet[rdata_start..rdata_end];
        let ttl = packet
            .get(after_name + 4..after_name + 8)
            .and_then(|b| b.try_into().ok())
            .map(u32::from_be_bytes)
            .unwrap_or(0);
        off = rdata_end;

        if ttl == 0 {
            continue;
        }
        match rtype {
            TYPE_PTR if name == MDNS_SERVICE => {
                if let Some((target, _)) = read_dns_name(packet, rdata_start) {
                    instances.insert(target);
                }
            }
            TYPE_SRV if rdata.len() >= 6 => {
                if let (Some(port), Some((target, _))) = (read_u16(rdata, 4), read_dns_name(packet, rdata_start + 6)) {
                    if port > 0 {
                        srvs.insert(name, (target, port));
                    }
                }
            }
            TYPE_TXT => {
                txts.insert(name, parse_txt(rdata));
            }
            TYPE_A if rdata.len() == 4 => {
                let ip = Ipv4Addr::new(rdata[0], rdata[1], rdata[2], rdata[3]);
                if !ip.is_loopback() && !ip.is_unspecified() {
                    addrs.entry(name).or_default().push(ip);
                }
            }
            _ => {}
        }
    }

    let mut out = Vec::new();
    let mut seen_urls = HashSet::new();
    for instance in instances {
        let Some((host, port)) = srvs.get(&instance) else {
            continue;
        };
        let Some(ips) = addrs.get(host) else {
            continue;
        };
        let txt = txts.get(&instance);
        let scheme = if txt.and_then(|m| m.get("https")).is_some_and(|v| v == "1") {
            "https"
        } else {
            "http"
        };
        let path = txt
            .and_then(|m| m.get("path"))
            .map(|p| p.trim().trim_end_matches('/'))
            .filter(|p| !p.is_empty() && *p != "/" && p.starts_with('/'))
            .unwrap_or("");
        let label = instance
            .strip_suffix(&format!(".{MDNS_SERVICE}"))
            .unwrap_or(&instance)
            .to_string();
        if let Some(ip) = ips.first() {
            let url = format!("{scheme}://{ip}:{port}{path}");
            if seen_urls.insert(url.clone()) {
                out.push(DiscoveredServer { url, name: label });
            }
        }
    }
    out
}

pub fn discover(timeout: Duration) -> Vec<DiscoveredServer> {
    let Ok(sock) = UdpSocket::bind(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0)) else {
        return Vec::new();
    };
    let _ = sock.set_read_timeout(Some(Duration::from_millis(250)));
    let query = build_ptr_query(MDNS_SERVICE);
    let _ = sock.send_to(&query, SocketAddrV4::new(MDNS_ADDR, MDNS_PORT));

    let deadline = Instant::now() + timeout;
    let mut buf = [0u8; 4096];
    let mut found = Vec::new();
    let mut seen = HashSet::new();
    while Instant::now() < deadline {
        match sock.recv_from(&mut buf) {
            Ok((len, _)) => {
                for server in parse_mdns_response(&buf[..len]) {
                    if seen.insert(server.url.clone()) {
                        found.push(server);
                    }
                }
            }
            Err(_) => {
                if Instant::now() >= deadline {
                    break;
                }
            }
        }
    }
    found.sort_by(|a, b| a.url.cmp(&b.url));
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn push_rr(pkt: &mut Vec<u8>, name: &[u8], rtype: u16, ttl: u32, rdata: &[u8]) {
        pkt.extend_from_slice(name);
        pkt.extend_from_slice(&rtype.to_be_bytes());
        pkt.extend_from_slice(&1u16.to_be_bytes());
        pkt.extend_from_slice(&ttl.to_be_bytes());
        pkt.extend_from_slice(&(rdata.len() as u16).to_be_bytes());
        pkt.extend_from_slice(rdata);
    }

    #[test]
    fn builds_ptr_query() {
        let q = build_ptr_query(MDNS_SERVICE);
        assert_eq!(read_u16(&q, 4), Some(1));
        let (name, off) = read_dns_name(&q, 12).unwrap();
        assert_eq!(name, MDNS_SERVICE);
        assert_eq!(read_u16(&q, off), Some(TYPE_PTR));
    }

    #[test]
    fn parses_synthetic_compressed_response() {
        let mut pkt = vec![0, 0, 0x84, 0, 0, 0, 0, 4, 0, 0, 0, 0];
        let service_off = pkt.len() as u16;
        let service_name = encode_dns_name(MDNS_SERVICE);
        let mut instance_name = encode_dns_name("studio-box._conclavehub._tcp.local");
        // Test pointer compression inside PTR rdata too.
        let mut ptr_rdata = encode_dns_name("studio-box");
        ptr_rdata.pop();
        ptr_rdata.extend_from_slice(&(0xc000u16 | service_off).to_be_bytes());
        push_rr(&mut pkt, &service_name, TYPE_PTR, 120, &ptr_rdata);

        let host_name = encode_dns_name("studio.local");
        let mut srv_rdata = vec![0, 0, 0, 0];
        srv_rdata.extend_from_slice(&3156u16.to_be_bytes());
        srv_rdata.extend_from_slice(&host_name);
        push_rr(&mut pkt, &instance_name, TYPE_SRV, 120, &srv_rdata);

        let txt_rdata = [b"\x07https=1".as_slice(), b"\x09path=/hub".as_slice()].concat();
        push_rr(&mut pkt, &instance_name, TYPE_TXT, 120, &txt_rdata);

        push_rr(&mut pkt, &host_name, TYPE_A, 120, &[192, 168, 1, 55]);
        // Keep compiler happy if unused
        instance_name.clear();

        let servers = parse_mdns_response(&pkt);
        assert_eq!(
            servers,
            vec![DiscoveredServer {
                url: "https://192.168.1.55:3156/hub".into(),
                name: "studio-box".into(),
            }]
        );
    }
}
