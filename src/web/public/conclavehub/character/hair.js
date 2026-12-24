/**
 * @fileoverview Hair of the 3D avatar: fringe, sides and back.
 */
import { cut } from './mesh-tools.js';
import * as T from '../vendor/character-three.js';

/** Adds the hair of the recipe to the head. */
export function addHair({ side, fringe, add, back, tip, hair, H, hat, ball, rnd, tube, HB, tor, k2 }) {
  // hair
  const short = side !== 'long' && side !== 'hime',
    cr = fringe === 'cepak' ? 1.04 : 1.09;
  add(
    cut(new T.IcosahedronGeometry(cr, 4), (x, y, z) => (y < -0.18 && z < 0.6) || (y < 0.2 && z < 0.1) || z < -0.55),
    back === 'undercut' ? tip : hair,
    H,
    [0, 0.07, 0.05],
    [0, 0, 0],
    [1, 0.98, 1]
  );
  if (fringe === 'keriting' || fringe === 'afro') {
    const A = fringe === 'afro';
    for (let i = 0; i < (A ? 60 : 46); i++) {
      const z = 1 - ((i + 0.5) / (A ? 60 : 46)) * 1.45,
        a = i * 2.4,
        q = Math.sqrt(1 - z * z),
        x = Math.cos(a) * q,
        y = Math.sin(a) * q;
      if (y < -0.3 && z < 0.5) continue;
      if (hat && z > 0.75) continue;
      ball(
        A ? 0.42 : 0.27,
        [x * (A ? 1.28 : 1.1), y * (A ? 1.25 : 1.05) + 0.05, z * (A ? 1.25 : 1.05) + 0.05],
        i % 5 ? hair : tip,
        H
      );
    }
  } else if (fringe !== 'cepak')
    for (let q = 0; q < 16; q++) {
      const t = (6.283 * q) / 16,
        dx = Math.sin(t),
        dy = -Math.cos(t),
        fr = Math.max(0, -dy) ** 1.4,
        J = fringe === 'jabrik' ? 1 : 0,
        up = fringe === 'jambul' || fringe === 'naik';
      if (up && fr > 0.25 && fringe === 'naik') continue;
      let end =
        0.42 * (fr > 0.3 ? fr : 0) +
        (short ? -0.3 : -0.55) * Math.max(0, dy) +
        (short ? 0.02 : -0.2) * (1 - Math.abs(dy)) * (1 - fr);
      if (fringe === 'mata' && dx > 0.1 && fr > 0.2) end -= 0.5;
      const sw = { kanan: 0.38, kiri: -0.38, belah: Math.sign(dx || 1) * 0.36, mata: 0.22, jambul: 0.25 }[fringe] || 0,
        S = sw * fr,
        R = 1.12,
        w = 0.28 + rnd() * 0.07,
        lf = (0.1 + (up ? 0.35 : 0)) * fr + J * 0.12,
        pt = (z, q) => {
          const e = Math.sqrt(Math.max(0.02, 1 - z * z));
          return [dx * q * e, dy * q * 0.94 * e + 0.04, z * 1.05];
        },
        p1 = pt(0.86, R + 0.03),
        p2 = pt((0.86 + end) / 2, R + 0.08 + J * 0.1),
        p3 = pt(end, R + 0.03 + J * 0.2),
        p4 = pt(end - 0.2 + J * 0.3 + (up ? 0.5 * fr : 0), R + 0.02 + J * 0.42);
      tube(
        [
          [dx * 0.08, dy * 0.08 + 0.12, 1.08 + J * 0.2 * (hat ? 0 : 1), 0.1],
          [...p1, w],
          [p2[0] + S * 0.4, p2[1] - lf * 0.6, p2[2] + lf, w],
          [p3[0] + S * 0.8, p3[1] - lf * 0.5, p3[2] + lf, w * 0.72],
          [p4[0] + S, p4[1], p4[2] + (up ? 0.4 * fr : 0), 0.015],
        ],
        J && q % 4 === 0 ? tip : hair,
        H
      );
    }
  if (fringe === 'jambul' && !hat)
    for (let q = 0; q < 5; q++) {
      const x = -0.5 + 0.25 * q;
      tube(
        [
          [x, -0.5, 0.75, 0.2],
          [x * 1.1, -0.75, 1.15, 0.26],
          [x * 1.2 + 0.15, -0.5, 1.45, 0.15],
          [x * 1.2 + 0.3, -0.15, 1.4, 0.01],
        ],
        q % 2 ? hair : tip,
        H
      );
    }
  if ((fringe === 'jabrik' || back === 'spikes') && !hat)
    for (let q = 0; q < (back === 'spikes' ? 11 : 7); q++) {
      const a = q * 0.9,
        L = back === 'spikes' ? 1.95 : 1.6;
      tube(
        [
          [Math.cos(a) * 0.35, 0.1 + Math.sin(a) * 0.35, 0.95, 0.22],
          [Math.cos(a) * 0.6, 0.1 + Math.sin(a) * 0.5, 1.35, 0.15],
          [Math.cos(a) * 0.85, Math.sin(a) * 0.6, L, 0.01],
        ],
        q % 3 ? hair : tip,
        H
      );
    }
  for (const s of [-1, 1]) {
    if (side === 'long')
      tube(
        [
          [s * 0.8, -0.5, 0.5, 0.16],
          [s * 1.02, -0.45, 0.05, 0.19],
          [s * 1, -0.5, -0.5, 0.16],
          [s * 0.88, -0.5, -1, 0.02],
        ],
        tip,
        H
      );
    if (side === 'short')
      tube(
        [
          [s * 0.85, -0.45, 0.5, 0.14],
          [s * 1.02, -0.4, 0.05, 0.15],
          [s * 0.98, -0.45, -0.28, 0.02],
        ],
        hair,
        H
      );
    if (side === 'hime')
      tube(
        [
          [s * 0.82, -0.5, 0.5, 0.2],
          [s * 1.04, -0.46, 0.05, 0.24],
          [s * 1.02, -0.5, -0.45, 0.24],
          [s * 1.0, -0.5, -0.62, 0.2],
        ],
        hair,
        H
      );
    const tw = (p, m = hair) =>
      tube(
        p.map(([x, ...q]) => [x * s, ...q]),
        m,
        HB
      );
    if (back === 'twin') {
      tw([
        [0.85, 0.15, 0.6, 0.2],
        [1.45, 0.2, 0.65, 0.34],
        [1.75, 0.15, -0.3, 0.36],
        [1.6, 0, -1.2, 0.26],
        [1.85, -0.1, -1.8, 0.03],
      ]);
      tor(0.2, 0.08, [s, 0.15, 0.62], k2, HB, [0, Math.PI / 2, 0]);
    }
    if (back === 'twinlow') {
      tw([
        [0.85, 0.2, -0.35, 0.2],
        [1.2, 0.15, -0.6, 0.28],
        [1.3, 0.1, -1.2, 0.28],
        [1.35, 0, -1.9, 0.03],
      ]);
      tor(0.18, 0.07, [s * 1, 0.18, -0.45], k2, HB, [0, 0.8 * s, 0]);
    }
    if (back === 'buns') {
      ball(0.42, [s * 0.85, 0.2, 0.95], hair, HB);
      tor(0.3, 0.07, [s * 0.75, 0.18, 0.8], k2, HB, [0, s * 0.7, 0]);
    }
    if (back === 'braids') {
      for (let q = 0; q < 8; q++)
        ball(0.21 - 0.012 * q, [s * (1 + 0.03 * q), -0.2, -0.5 - 0.2 * q], q % 2 ? hair : tip, HB);
      ball(0.1, [s * 1.22, -0.2, -2.1], k2, HB);
    }
    if (back === 'drill')
      tw(
        Array.from({ length: 13 }, (_, q) => [
          1.3 + 0.16 * Math.cos(q * 1.3),
          0.1 + 0.16 * Math.sin(q * 1.3),
          0.45 - 0.16 * q,
          0.28 - 0.018 * q,
        ])
      );
  }
  const long = (n, f) => {
    for (let q = 0; q < n; q++) tube(f(-1.1 + (2.2 * q) / (n - 1), q), q % 3 ? hair : tip, HB);
  };
  if (back === 'long')
    long(9, (x) => [
      [x * 0.8, 0.55, 0.5, 0.3],
      [x * 1.05, 0.6, -0.3, 0.34],
      [x * 1.25, 0.55, -1.2, 0.32],
      [x * 1.45, 0.5, -2, 0.04],
    ]);
  if (back === 'wave')
    long(9, (x, q) => [
      [x * 0.8, 0.55, 0.5, 0.3],
      [x * 1.2, 0.6, -0.2, 0.36],
      [x * 1.0, 0.55, -0.8, 0.34],
      [x * 1.5, 0.5, -1.4, 0.3],
      [x * 1.35, 0.5, -2, 0.04],
    ]);
  if (back === 'wolf')
    long(9, (x) => [
      [x * 0.8, 0.5, 0.5, 0.3],
      [x * 1.05, 0.5, -0.3, 0.3],
      [x * 1.1, 0.45, -0.8, 0.22],
      [x * 1.35, 0.4, -1.15, 0.02],
    ]);
  if (back === 'bob')
    for (let q = 0; q < 9; q++) {
      const t = (Math.PI * q) / 8,
        x = Math.cos(t),
        y = Math.sin(t) * 0.8;
      tube(
        [
          [x * 0.9, y, 0.5, 0.3],
          [x * 1.1, y + 0.05, -0.2, 0.34],
          [x * 0.95, y, -0.85, 0.1],
        ],
        q % 4 ? hair : tip,
        HB
      );
    }
  if (back === 'pony' || back === 'sidepony') {
    const k = back === 'pony' ? 1 : 0.8;
    tube(
      [
        [0.5 * k, 0.5, 0.8, 0.2],
        [1.2, 0.5, 1.15 * k, 0.36],
        [1.8, 0.4, 0.4, 0.4],
        [1.75, 0.2, -0.6, 0.3],
        [1.95, 0.1, -1.3, 0.02],
      ],
      hair,
      HB
    );
    tor(0.22, 0.08, [0.62 * k, 0.5, 0.85], k2, HB, [0, 0.8, 0]);
  }
  if (back === 'drillpony') {
    tube(
      Array.from({ length: 14 }, (_, q) => [
        1.2 + 0.2 * Math.cos(q * 1.2) + 0.03 * q,
        0.3 + 0.16 * Math.sin(q * 1.2),
        0.9 - 0.17 * q,
        0.3 - 0.02 * q,
      ]),
      hair,
      HB
    );
    tor(0.22, 0.08, [0.8, 0.35, 0.85], k2, HB, [0, 0.8, 0]);
  }
  if (back === 'lowpony') {
    tube(
      [
        [0.2, 0.8, -0.5, 0.25],
        [0.9, 0.6, -0.8, 0.28],
        [1.2, 0.3, -1.4, 0.24],
        [1.1, 0, -1.9, 0.02],
      ],
      hair,
      HB
    );
  }
  if (back === 'braid') {
    for (let q = 0; q < 8; q++)
      ball(0.24 - 0.014 * q, [0.75 + 0.06 * q, 0.2 - 0.04 * q, -0.5 - 0.19 * q], q % 2 ? hair : tip, HB);
  }
  if (back === 'onebun' && !hat) {
    ball(0.42, [0, 0.35, 1.2], hair, HB);
    tor(0.26, 0.07, [0, 0.3, 1.02], k2, HB);
  }
  if (!short && fringe !== 'keriting' && !hat)
    for (const q of [-1, 1])
      tube(
        [
          [q * 0.05, 0.1, 1.05, 0.08],
          [q * 0.15, 0, 1.28, 0.06],
          [q * 0.35, -0.15, 1.3, 0.01],
        ],
        hair,
        H
      );
}
