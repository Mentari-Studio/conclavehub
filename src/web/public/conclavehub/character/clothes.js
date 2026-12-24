/**
 * @fileoverview Outfit, face extras and what the 3D avatar carries on its back.
 */
import * as T from '../vendor/character-three.js';
import { cy, uv, warp } from './mesh-tools.js';
import { OUTFIT } from './presets.js';

/** Glasses, mask, beard and blush. */
export function addFaceExtras({ r, sf, tube, dark, H, tor, grp, box, ball, mat, my, hair, gold, sphere, D, mats }) {
  // face
  const F = r.face;
  for (const s of [-1, 1]) {
    const gx = [s * 0.4, sf(0.4, 0) - 0.13, -0.08],
      arm = () =>
        tube(
          [
            [s * 0.7, -0.78, -0.02, 0.02],
            [s * 1.02, -0.2, 0, 0.02],
            [s * 1.06, 0.1, 0, 0.02],
          ],
          dark,
          H
        );
    if (F === 'kacamata bulat') {
      tor(0.33, 0.025, gx, dark, H, [Math.PI / 2, 0, s * 0.3]);
      arm();
    }
    if (F === 'kacamata kotak' || F === 'kacamata hitam') {
      const e = grp(H, gx, [0, 0, s * 0.3]);
      if (F === 'kacamata hitam') box([0.64, 0.04, 0.46], [0, 0, 0], dark, e);
      else
        for (const [a, b, x, z] of [
          [0.66, 0.05, 0, 0.23],
          [0.66, 0.05, 0, -0.23],
          [0.05, 0.5, 0.31, 0],
          [0.05, 0.5, -0.31, 0],
        ])
          box([a, 0.04, b], [x, 0, z], dark, e);
      arm();
    }
    if (F === 'bintik')
      for (let q = 0; q < 3; q++)
        ball(0.025, [s * (0.5 + 0.1 * q), sf(0.5 + 0.1 * q, -0.3) - 0.0, -0.28 - 0.06 * (q % 2)], mat('#a8603f'), H);
    if (F === 'kumis')
      tube(
        [
          [0, my - 0.02, -0.42, 0.05],
          [s * 0.15, my + 0.02, -0.43, 0.06],
          [s * 0.32, my + 0.1, -0.4, 0.01],
        ],
        hair,
        H
      );
  }
  if (F.startsWith('kacamata'))
    tube(
      [
        [-0.1, -1.02, -0.02, 0.02],
        [0, -1.06, 0.02, 0.02],
        [0.1, -1.02, -0.02, 0.02],
      ],
      dark,
      H
    );
  if (F === 'monokel') {
    tor(0.34, 0.03, [0.4, sf(0.4, 0) - 0.13, -0.08], gold, H, [Math.PI / 2, 0, 0.3]);
    tube(
      [
        [0.65, -0.85, -0.3, 0.015],
        [0.85, -0.6, -0.7, 0.015],
      ],
      gold,
      H
    );
  }
  if (F === 'masker') sphere(mat('#39405a', { side: D }), (x, y, z) => z > -0.36 || y > 0.3);
  if (F === 'janggut') sphere(hair, (x, y, z) => z > -0.5 || y > 0.25, 1.07);
  if (F === 'penutup mata') {
    ball(0.32, [-0.4, sf(0.4, 0) - 0.07, -0.08], dark, H, [1, 0.3, 1.1], 2);
    tube(
      [
        [-0.7, -0.78, 0.1, 0.03],
        [0, -1, 0.45, 0.03],
        [0.85, -0.5, 0.8, 0.03],
      ],
      dark,
      H
    );
  }
  if (F === 'plester') {
    const e = grp(H, [0.5, sf(0.5, -0.35) - 0.02, -0.36], [0, 0.5, 0.5]);
    box([0.3, 0.03, 0.1], [0, 0, 0], mat('#f0d0a0'), e);
    box([0.1, 0.04, 0.1], [0, 0, 0], mat('#fff0d8'), e);
  }
  if (F === 'visor')
    box(
      [1.75, 0.06, 0.42],
      [0, -1.08, -0.06],
      (mats.vs ??= new T.MeshBasicMaterial({ color: '#5ce0e8', transparent: true, opacity: 0.5 })),
      H
    );
  return { F };
}

/** The outfit, and wings, cape or bag. */
export function addClothes({
  add,
  M,
  mat,
  sk,
  B,
  r,
  k1,
  k2,
  white,
  dark,
  skin,
  tor,
  tube,
  cone,
  ball,
  box,
  gold,
  steel,
  flat,
  c2,
  C,
  mats,
  D,
  grp,
}) {
  // body
  add(
    cy(M ? 0.33 : 0.27, M ? 0.33 : 0.27, 0.6, 9),
    mat(new T.Color(sk).multiplyScalar(0.82).getStyle(), { emissive: sk, emissiveIntensity: 0.18 }),
    B,
    [0, 0.02, 0.86]
  );
  const [bc, sc2, ...O] = OUTFIT[r.outfit],
    cl = { 1: k1, 2: k2, w: white, d: dark, s: skin },
    has = (x) => O.includes(x),
    bm = cl[bc],
    lite = bc === 'w' ? k1 : white;
  add(
    warp(uv(12, 8), (x, y, z) => [
      x * ((M ? 0.95 : 0.82) - 0.1 * Math.max(0, -z)),
      y * (M ? 0.58 : 0.54),
      z * 1.05 - 0.4 - 0.1 * Math.abs(x) * Math.max(0, z),
    ]),
    bm,
    B
  );
  const fy = (z) => -(M ? 0.58 : 0.54) * Math.sqrt(Math.max(0.1, 1 - ((z + 0.4) / 1.05) ** 2)) - 0.03;
  const pair = (f) => [-1, 1].forEach(f);
  if (has('hood')) tor(0.44, 0.18, [0, 0.1, 0.7], bm, B, [0.25, 0, 0]);
  if (has('strings'))
    pair((s) =>
      tube(
        [
          [s * 0.14, -0.46, 0.6, 0.03],
          [s * 0.15, -0.62, 0.2, 0.03],
        ],
        k2,
        B
      )
    );
  if (has('sailor')) cone(0.68, 0.24, [0, 0, 0.5], k2, B, [0, 0, 0], 9, 0.36);
  if (has('bow')) {
    pair((s) => cone(0.2, 0.36, [s * 0.2, fy(0.4) - 0.08, 0.4], k2, B, [0, (-s * Math.PI) / 2, 0], 4));
    ball(0.1, [0, fy(0.4) - 0.14, 0.4], k2, B);
  }
  if (has('shirt')) {
    cone(0.42, 0.22, [0, 0, 0.62], lite, B, [0, 0, 0], 9, 0.3);
    box([0.34, 0.05, 0.66], [0, fy(0.25) + 0.0, 0.22], lite, B, [0.16, 0, 0]);
  }
  if (has('tie')) box([0.15, 0.06, 0.6], [0, fy(0.2) - 0.04, 0.2], k2, B, [0.15, 0, 0]);
  if (has('lapel'))
    pair((s) =>
      tube(
        [
          [s * 0.36, -0.1, 0.65, 0.07],
          [s * 0.28, -0.54, 0.35, 0.1],
          [s * 0.04, -0.66, -0.2, 0.06],
        ],
        bc === 'd' ? mat('#4a4456') : bc === 'w' ? mat('#dfe6ea') : dark,
        B
      )
    );
  if (has('collar')) pair((s) => box([0.3, 0.07, 0.16], [s * 0.18, -0.42, 0.58], lite, B, [0.5, s * 0.35, s * 0.3]));
  if (has('cross'))
    pair((s) =>
      tube(
        [
          [s * 0.42, -0.05, 0.72, 0.1],
          [s * 0.22, -0.52, 0.35, 0.12],
          [-s * 0.12, -0.66, -0.1, 0.1],
        ],
        k2,
        B
      )
    );
  if (has('obi')) box([1.45, 1.12, 0.34], [0, 0, -0.42], k2, B);
  if (has('belt')) {
    box([M ? 1.75 : 1.5, 1.14, 0.16], [0, 0, -0.36], bc === 'd' ? k2 : dark, B);
    box([0.2, 0.06, 0.2], [0, -0.6, -0.36], gold, B);
  }
  if (has('dots'))
    for (let i = 0; i < 14; i++) {
      const x = -0.55 + ((i * 37) % 12) * 0.1,
        z = -0.35 + ((i * 53) % 10) * 0.09,
        e = Math.sqrt(Math.max(0.05, 1 - (x / (M ? 0.95 : 0.82)) ** 2));
      ball(0.05, [x, fy(z) * e, z], k2, B);
    }
  if (has('ring')) tor(0.36, 0.09, [0, 0, 0.66], k2, B);
  if (has('ringbig')) tor(0.42, 0.14, [0, 0.02, 0.66], has('glow') ? dark : steel, B);
  if (has('turtle')) add(cy(0.36, 0.42, 0.34, 9), bm, B, [0, 0, 0.72]);
  if (has('stripe'))
    [0.05, -0.2].forEach((z) =>
      add(
        cy(1, 1, 0.09, 12),
        k2,
        B,
        [0, 0, z],
        [0, 0, 0],
        [
          (M ? 0.95 : 0.82) * 1.0 * Math.sqrt(1 - ((z + 0.4) / 1.05) ** 2) + 0.02,
          (M ? 0.58 : 0.54) * Math.sqrt(1 - ((z + 0.4) / 1.05) ** 2) + 0.02,
          1,
        ]
      )
    );
  if (has('buttons')) [0.3, 0.05, -0.2].forEach((z) => ball(0.05, [0, fy(z) - 0.03, z], gold, B));
  if (has('buttons2')) [0.3, 0.05, -0.2].forEach((z) => pair((s) => ball(0.05, [s * 0.2, fy(z) - 0.01, z], dark, B)));
  if (has('zip')) box([0.06, 0.05, 0.95], [0, fy(0.1) - 0.0, 0.05], steel, B, [0.08, 0, 0]);
  if (has('badge')) ball(0.14, [0.32, fy(0.2) + 0.04, 0.2], k2, B, [1, 0.4, 1]);
  if (has('pocket')) box([0.34, 0.05, 0.26], [0.32, fy(0) + 0.05, -0.02], bc === 'w' ? mat('#dfe6ea') : k2, B);
  if (has('plus')) {
    box([0.1, 0.06, 0.3], [0.3, fy(0.15) + 0.02, 0.15], mat('#d8433f'), B);
    box([0.3, 0.06, 0.1], [0.3, fy(0.15) + 0.02, 0.15], mat('#d8433f'), B);
  }
  if (has('scarf')) {
    tor(0.4, 0.16, [0, 0, 0.66], k2, B);
    tube(
      [
        [0.2, -0.4, 0.6, 0.12],
        [0.28, -0.62, 0.25, 0.14],
        [0.25, -0.66, -0.1, 0.04],
      ],
      k2,
      B
    );
  }
  if (has('apron')) {
    box([0.72, 0.1, 0.95], [0, fy(0) + 0.02, -0.15], bc === 'w' ? k1 : white, B);
    pair((s) =>
      tube(
        [
          [s * 0.3, fy(0.3), 0.3, 0.05],
          [s * 0.3, -0.1, 0.68, 0.05],
        ],
        bc === 'w' ? k1 : white,
        B
      )
    );
  }
  if (has('frill'))
    for (let q = 0; q < 9; q++) ball(0.15, [Math.cos(q * 0.698) * 0.6, Math.sin(q * 0.698) * 0.46, 0.46], white, B);
  if (has('straps')) {
    pair((s) => {
      tube(
        [
          [s * 0.34, fy(0.2), 0.15, 0.07],
          [s * 0.36, -0.1, 0.66, 0.07],
        ],
        k2,
        B
      );
      ball(0.06, [s * 0.34, fy(0.15) - 0.04, 0.15], gold, B);
    });
    box([0.8, 0.08, 0.5], [0, fy(0) + 0.0, -0.1], k2, B);
  }
  if (has('armor')) {
    pair((s) => ball(0.42, [s * 0.82, 0, 0.36], steel, B, [1, 0.9, 0.75]));
    add(cy(0.36, 0.5, 0.2, 9), steel, B, [0, 0, 0.6]);
  }
  if (has('gem')) ball(0.13, [0, fy(0.3) - 0.05, 0.32], flat(c2), B, [1, 0.5, 1]);
  if (has('cape')) add(cy(0.4, 1.02, 0.75, 9), k2, B, [0, 0.05, 0.28]);
  if (has('epaulet'))
    pair((s) => {
      box([0.42, 0.4, 0.08], [s * 0.66, 0, 0.56], gold, B, [0, s * 0.35, 0]);
      ball(0.08, [s * 0.86, 0, 0.46], gold, B);
    });
  if (has('sash'))
    tube(
      [
        [-0.6, -0.2, 0.6, 0.09],
        [0, -0.64, 0.15, 0.11],
        [0.55, -0.4, -0.4, 0.09],
      ],
      k2,
      B
    );
  if (has('panel')) {
    box([0.5, 0.08, 0.34], [0, fy(0.1), 0.1], steel, B);
    ['#f2575a', '#ffd35c', '#6fe0a0'].forEach((c, i) =>
      ball(0.05, [-0.14 + 0.14 * i, fy(0.1) - 0.06, 0.12], flat(c), B)
    );
  }
  if (has('glow')) pair((s) => box([0.06, 0.05, 0.8], [s * 0.25, fy(0) + 0.02, 0], flat(c2), B));
  const K = r.back;
  pair((s) => {
    if (K === 'sayap malaikat')
      for (let q = 0; q < 4; q++)
        tube(
          [
            [s * 0.5, 0.6, 0.2, 0.12],
            [s * (1.2 + 0.15 * q), 0.8, 1.1 - 0.45 * q, 0.24],
            [s * (2.1 - 0.12 * q), 0.8, 1.35 - 0.6 * q, 0.04],
          ],
          white,
          B
        );
    if (K === 'sayap kelelawar')
      for (let q = 0; q < 4; q++)
        tube(
          [
            [s * 0.5, 0.6, 0.2, 0.1],
            [s * 1.3, 0.8, 1.2 - 0.3 * q, 0.2],
            [s * (2.1 - 0.1 * q), 0.8, 1.2 - 0.65 * q, 0.02],
          ],
          dark,
          B
        );
    if (K === 'sayap peri')
      for (const z of [1, -0.1])
        add(
          C,
          (mats.wg ??= new T.MeshLambertMaterial({ color: '#bff0f0', transparent: true, opacity: 0.75, side: D })),
          B,
          [s * 1.35, 0.8, z],
          [0, s * (z > 0 ? -0.6 : 0.5), 0],
          [0.75, 1, z > 0 ? 0.5 : 0.35]
        );
    if (K === 'pedang') {
      const e = grp(B, [s * 0.7, 0.75, 0.8], [0, s * 0.8, 0]);
      box([0.13, 0.05, 3.0], [0, 0, 0.1], steel, e);
      box([0.42, 0.12, 0.1], [0, 0, 1], gold, e);
      box([0.12, 0.12, 0.6], [0, 0, 1.35], dark, e);
    }
    if (K === 'ransel')
      tube(
        [
          [s * 0.5, -0.1, 0.6, 0.09],
          [s * 0.52, -0.5, 0.2, 0.09],
          [s * 0.5, -0.4, -0.4, 0.08],
        ],
        mat('#b8703f'),
        B
      );
  });
  if (K === 'jubah')
    add(
      warp(uv(12, 8), (x, y, z) => [x * 1.35, y * 0.4 + 0.45, z * 1.3 - 0.4]),
      k2,
      B
    );
  if (K === 'ransel') box([1.3, 0.5, 1.1], [0, 0.75, 0.1], mat('#b8703f'), B);
  return { sc2, cl, has };
}
