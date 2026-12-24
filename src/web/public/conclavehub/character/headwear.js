/**
 * @fileoverview Ears, hats and other things on the head of the 3D avatar.
 */
import { cut, cy, uv, warp } from './mesh-tools.js';
import * as T from '../vendor/character-three.js';

/** Ears of a person or an animal. */
export function addEars({ hat, r, grp, H, cone, hair, pink, tip, tube, ball, k2, gold, mat, skin }) {
  // ears
  const E = hat && !['elf', 'axolotl', 'domba'].includes(r.ears) ? '' : r.ears;
  for (const s of [-1, 1]) {
    if (['kucing', 'rubah', 'serigala'].includes(E)) {
      const h = { kucing: 0.62, rubah: 0.95, serigala: 0.75 }[E],
        e = grp(H, [s * 0.62, 0.05, 0.95], [0.1, s * 0.35, 0]);
      cone(0.36, h, [0, 0, h / 2], hair, e, [0, 0, 0], 4);
      cone(0.22, h * 0.72, [0, -0.13, h * 0.36], pink, e, [0, 0, 0], 4);
      if (E !== 'kucing') cone(0.13, h * 0.36, [0, 0, h * 0.86], tip, e, [0, 0, 0], 4);
    }
    if (E === 'kelinci')
      for (const [m, w, y] of [
        [hair, 0.2, 0],
        [pink, 0.11, -0.12],
      ])
        tube(
          [
            [s * 0.3, y + 0.05, 0.9, w * 0.7],
            [s * 0.42, y + 0.05, 1.4, w],
            [s * 0.5, y, 1.8, w * 0.9],
            [s * 0.75, y - 0.05, s > 0 ? 1.95 : 1.7, 0.03],
          ],
          m,
          H
        );
    if (E === 'anjing')
      tube(
        [
          [s * 0.5, 0.1, 1.0, 0.15],
          [s * 0.95, 0.05, 0.98, 0.26],
          [s * 1.2, -0.02, 0.5, 0.26],
          [s * 1.18, -0.05, 0.12, 0.06],
        ],
        tip,
        H
      );
    if (E === 'tikus' || E === 'beruang') {
      const q = E === 'tikus' ? 0.46 : 0.33;
      ball(q, [s * 0.75, 0.08, 0.98], hair, H, [1, 0.45, 1]);
      ball(q * 0.62, [s * 0.75, -0.08, 0.98], pink, H, [1, 0.4, 1]);
    }
    if (E === 'iblis')
      tube(
        [
          [s * 0.55, 0, 0.9, 0.16],
          [s * 0.95, -0.05, 1.15, 0.14],
          [s * 1.05, -0.1, 1.5, 0.09],
          [s * 0.85, -0.12, 1.75, 0.01],
        ],
        k2,
        H
      );
    if (E === 'oni') cone(0.15, 0.75, [s * 0.42, -0.6, 1.2], gold, H, [0.3, s * 0.25, 0]);
    if (E === 'naga') {
      tube(
        [
          [s * 0.5, 0.1, 0.9, 0.17],
          [s * 0.8, 0.25, 1.3, 0.14],
          [s * 0.85, 0.5, 1.6, 0.09],
          [s * 0.75, 0.6, 1.85, 0.01],
        ],
        k2,
        H
      );
      tube(
        [
          [s * 0.75, 0.1, 0.7, 0.1],
          [s * 1.1, 0.2, 0.95, 0.07],
          [s * 1.25, 0.25, 1.2, 0.01],
        ],
        k2,
        H
      );
    }
    if (E === 'domba')
      tube(
        Array.from({ length: 9 }, (_, q) => [
          s * (1.2 + 0.3 * Math.sin(q * 0.8)),
          -0.35 - 0.05 * q,
          0.4 + 0.34 * Math.cos(q * 0.8),
          0.2 - 0.02 * q,
        ]),
        mat('#d9c3a0'),
        H
      );
    if (E === 'elf') cone(0.17, 0.75, [s * 1.22, 0.1, -0.02], skin, H, [0, s * 1.25, 0], 4);
    if (E === 'axolotl')
      for (let q = 0; q < 3; q++)
        tube(
          [
            [s * 0.95, 0.1, 0.1 + 0.3 * q - 0.2, 0.1],
            [s * 1.35, 0.1, 0.25 + 0.4 * q - 0.3, 0.1],
            [s * 1.6, 0.05, 0.3 + 0.5 * q - 0.35, 0.01],
          ],
          tip,
          H
        );
  }
  if (E === 'unicorn')
    tube(
      [
        [0, -0.75, 0.75, 0.13],
        [0, -1, 1.15, 0.08],
        [0, -1.15, 1.5, 0.005],
      ],
      gold,
      H
    );
}

/** Hat, ribbon, headphones and the like. */
export function addHeadwear({ r, grp, H, cone, k2, ball, white, gold, add, tor, flat, dark, tube, k1, box, mat }) {
  // head
  const X = r.head;

  if (X === 'pita') {
    const e = grp(H, [0.1, -0.15, 1.28]);
    for (const s of [-1, 1]) cone(0.34, 0.6, [s * 0.34, 0, 0], k2, e, [0, (-s * Math.PI) / 2, 0], 4);
    ball(0.17, [0, -0.08, 0], k2, e);
  }
  if (X === 'bando')
    for (let q = 0; q < 9; q++) {
      const t = Math.PI * (0.15 + (0.7 * q) / 8);
      ball(0.17, [Math.cos(t) * 1.18, -0.15, Math.sin(t) * 1.24], white, H);
    }
  if (X === 'bunga') {
    for (let q = 0; q < 5; q++)
      ball(0.15, [0.8 + Math.cos(q * 1.257) * 0.17, -0.6, 0.72 + Math.sin(q * 1.257) * 0.17], k2, H, [1, 0.5, 1]);
    ball(0.1, [0.8, -0.7, 0.72], gold, H);
  }
  if (X === 'mahkota') {
    add(cy(0.46, 0.46, 0.16), gold, H, [0, 0, 1.22]);
    for (let q = 0; q < 6; q++)
      cone(0.13, 0.34, [Math.cos(q * 1.047) * 0.4, Math.sin(q * 1.047) * 0.4, 1.44], gold, H, [0, 0, 0], 4);
  }
  if (X === 'halo') tor(0.6, 0.07, [0, 0, 1.5], flat('#ffd35c'), H, [0.35, 0, 0]);
  if (X === 'headphone') {
    add(new T.TorusGeometry(1.28, 0.08, 5, 12, Math.PI), dark, H, [0, 0, 0.05], [Math.PI / 2, 0, 0]);
    for (const s of [-1, 1]) {
      const e = grp(H, [s * 1.3, -0.1, -0.02]);
      add(new T.CylinderGeometry(0.36, 0.36, 0.24, 9), dark, e, [0, 0, 0], [0, 0, Math.PI / 2]);
      add(new T.CylinderGeometry(0.2, 0.2, 0.06, 9), k2, e, [s * 0.13, 0, 0], [0, 0, Math.PI / 2]);
    }
  }
  if (X === 'goggles')
    for (const s of [-1, 1]) {
      const e = grp(H, [s * 0.36, -1.16, 0.74], [-0.45, 0, s * 0.25]);
      ball(0.3, [0, 0, 0], gold, e, [1, 0.5, 1], 2);
      ball(0.22, [0, -0.09, 0], flat('#7fd0f0'), e, [1, 0.4, 1], 2);
      tube(
        [
          [s * 0.6, -1.1, 0.74, 0.07],
          [s * 1.1, -0.6, 0.7, 0.07],
          [s * 1.3, 0, 0.66, 0.07],
        ],
        dark,
        H
      );
    }
  if (X === 'baret') {
    ball(1.02, [0.18, 0.1, 0.95], k2, H, [1.08, 1, 0.42], 2);
    ball(0.08, [0.18, 0.1, 1.4], k2, H);
  }
  if (X === 'kupluk') {
    add(
      cut(new T.IcosahedronGeometry(1.42, 4), (x, y, z) => z < 0.6),
      k2,
      H,
      [0, 0.05, 0.1]
    );
    tor(1.28, 0.18, [0, 0.05, 0.68], k1, H);
    ball(0.26, [0, 0.05, 1.6], white, H);
  }
  if (X === 'topi') {
    add(
      cut(new T.IcosahedronGeometry(1.42, 4), (x, y, z) => z < 0.6),
      k2,
      H,
      [0, 0.05, 0.1]
    );
    add(cy(0.8, 0.8, 0.1, 14), k1, H, [0, -1.2, 0.72], [0.12, 0, 0], [1.1, 0.75, 1]);
  }
  if (X === 'topi koki') {
    add(cy(1.0, 1.0, 0.5), white, H, [0, 0.05, 0.95]);
    for (let q = 0; q < 6; q++)
      ball(0.5, [Math.cos(q * 1.047) * 0.55, 0.05 + Math.sin(q * 1.047) * 0.5, 1.35], white, H);
  }
  if (X === 'topi penyihir') {
    add(cy(1.5, 1.5, 0.1, 12), dark, H, [0, 0.1, 0.78]);
    tube(
      [
        [0, 0.1, 0.75, 0.85],
        [0, 0.15, 1.2, 0.6],
        [0.1, 0.25, 1.6, 0.35],
        [0.45, 0.3, 1.85, 0.04],
      ],
      dark,
      H
    );
    add(cy(0.88, 0.9, 0.2, 12), k2, H, [0, 0.12, 0.92]);
  }
  if (X === 'topi bajak laut') {
    add(cy(0.8, 1, 0.5), dark, H, [0, 0.1, 1.05]);
    add(
      warp(uv(14, 8), (x, y, z) => [x * 1.4, y * 0.16, z * (z > 0 ? 0.55 * (1 - 0.3 * x * x) : 0.28)]),
      dark,
      H,
      [0, -0.92, 0.98],
      [-0.15, 0, 0]
    );
    ball(0.18, [0, -1.06, 1.12], white, H, [1, 0.5, 1]);
    tube(
      [
        [0.7, -0.6, 1.1, 0.1],
        [1.2, -0.2, 1.6, 0.2],
        [1.6, 0.1, 1.5, 0.02],
      ],
      k2,
      H
    );
  }
  if (X === 'topi perawat') {
    box([0.85, 0.3, 0.5], [0, -0.4, 1.2], white, H, [-0.2, 0, 0]);
    box([0.1, 0.05, 0.3], [0, -0.59, 1.22], mat('#d8433f'), H, [-0.2, 0, 0]);
    box([0.3, 0.05, 0.1], [0, -0.59, 1.22], mat('#d8433f'), H, [-0.2, 0, 0]);
  }
}
