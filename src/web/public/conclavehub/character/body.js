/**
 * @fileoverview The 3D avatar's body: puts together head, hair, clothes and arms from a recipe.
 */
import * as T from '../vendor/character-three.js';
import { EYES, HAIR, PAL, SKIN } from './presets.js';
import { cut, rngOf, uv, warp } from './mesh-tools.js';
import { addHair } from './hair.js';
import { addEars, addHeadwear } from './headwear.js';
import { addClothes, addFaceExtras } from './clothes.js';

const BIGHAT = ['baret', 'kupluk', 'topi', 'topi koki', 'topi penyihir', 'topi bajak laut'];
/** Builds one character out of meshes; `tools` comes from mesh-tools.js. */
export function buildCharacter(r, { mat, flat, add, grp, ball, box, cone, tor, tubeGeo, tube, mats }) {
  const rnd = rngOf(JSON.stringify(r)),
    M = r.base === 'cowok',
    [hc, tc, c1, c2, ec] = PAL[r.pal],
    sk = SKIN[r.skin],
    [fringe, back, side] = HAIR[r.hair],
    hat = BIGHAT.includes(r.head);
  const D = T.DoubleSide,
    hair = mat(hc, { side: D }),
    tip = mat(tc, { side: D }),
    k1 = mat(c1),
    k2 = mat(c2),
    skin = mat(sk, { emissive: sk, emissiveIntensity: 0.28 }),
    pink = mat('#f2a0a8'),
    white = mat('#f7f1e6'),
    dark = mat('#2b2733'),
    gold = mat('#e9b949'),
    steel = mat('#b9c4d2'),
    ink = flat('#2a1a1e');
  const root = new T.Group();
  root.rotation.x = -Math.PI / 2;
  const HP = grp(root, [0, 0, 0.86]),
    H = grp(HP, [0, -0.02, 0.98]),
    B = grp(root),
    HB = grp(H),
    BR = grp(H);
  HP.rotation.order = 'ZYX';
  const [jw, jl, ck] = {
    bulat: [0.34, 1.04, 0.06],
    lonjong: [0.3, 1.12, 0.03],
    tajam: [0.46, 1.13, 0.05],
    kotak: [0.16, 1.06, 0.02],
    hati: [0.5, 1.08, 0.1],
  }[r.shape];
  add(
    warp(uv(16, 11), (x, y, z) => {
      const k = Math.max(0, -z);
      x *= 1 + ck * Math.exp(-(((z + 0.25) / 0.3) ** 2)) - (M ? jw * 0.65 : jw) * k ** 2;
      return [x, y * (0.92 - 0.1 * k), z * (z > 0 ? 1.02 : jl + (M ? 0.03 : 0))];
    }),
    skin,
    H
  );
  const sf = (x, z) => -0.92 * Math.sqrt(Math.max(0.04, 1 - x * x - z * z)),
    sphere = (m, cutf, s = 1.04) =>
      add(cut(new T.IcosahedronGeometry(s, 4), cutf), m, H, [0, -0.02, -0.02], [0, 0, 0], [M ? 0.95 : 0.9, 0.95, jl]);
  for (const s of [-1, 1]) {
    ball(0.14, [s * 0.6, sf(0.6, -0.36) + 0.05, -0.36], mat(sk > '#b' ? '#ef9d93' : '#b0604a'), H, [1, 0.2, 0.5]);
    if (r.ears !== 'elf') ball(0.2, [s * 0.98, 0.08, -0.1], skin, H, [0.45, 0.7, 1]);
  }
  cone(0.05, 0.1, [0, -0.93, -0.22], skin, H, [1.4, 0, 0], 4);
  // eyes
  const C = new T.CircleGeometry(1, 20).rotateX(Math.PI / 2),
    half = new T.CircleGeometry(1, 20, 0, Math.PI).rotateX(Math.PI / 2),
    eyes = [],
    [ew, eh, tl, ld, la, pu, bt] = EYES[r.eyes].map((v, i) => (i === 5 ? v : +v));
  for (const s of [-1, 1]) {
    const g = grp(H, [s * 0.4, sf(0.4, 0) - 0.035, -0.08], [-0.02, 0, s * 0.36]),
      op = grp(g, [0, 0, 0], [0, -s * tl, 0]),
      ir = grp(op),
      lid = grp(g),
      clo = grp(g),
      hap = grp(g),
      lg = grp(op),
      h = (M ? 0.26 : 0.31) * eh,
      w = 0.25 * ew;
    const d = (m, x, y, z, a, b, par = op) =>
      add(C, typeof m === 'string' ? flat(m) : m, par, [x, y, z], [0, 0, 0], [a, 1, b]);
    d('#fff8f0', 0, 0, 0, w, h);
    d('#2a1a1e', 0, -0.006, 0, w * 0.86, h * 0.9, ir);
    d(ec, 0, -0.012, -0.015, w * 0.76, h * 0.8, ir);
    d(
      (mats.gl ??= new T.MeshBasicMaterial({ color: '#fff', transparent: true, opacity: 0.4, side: D })),
      0,
      -0.016,
      -h * 0.42,
      w * 0.45,
      h * 0.22,
      ir
    );
    const P = '#1c1016';
    if (pu === 'o') d(P, 0, -0.02, 0.02, w * 0.36, h * 0.45, ir);
    if (pu === 'slit') d(P, 0, -0.02, 0, w * 0.13, h * 0.66, ir);
    if (pu === 'ring') {
      d(P, 0, -0.02, 0, w * 0.45, h * 0.48, ir);
      d(ec, 0, -0.022, 0, w * 0.3, h * 0.32, ir);
      d(P, 0, -0.024, 0, w * 0.13, h * 0.14, ir);
    }
    if (pu === 'star') {
      d(P, 0, -0.02, 0.02, w * 0.36, h * 0.45, ir);
      d('#ffe27a', 0, -0.028, 0, w * 0.12, h * 0.36, ir);
      d('#ffe27a', 0, -0.028, 0, w * 0.44, h * 0.1, ir);
    }
    if (pu === 'plus') {
      d('#fff', 0, -0.02, 0, w * 0.12, h * 0.42, ir);
      d('#fff', 0, -0.02, 0, w * 0.42, h * 0.12, ir);
    }
    if (pu === 'heart') {
      for (const q of [-1, 1]) d('#ff5f8a', q * w * 0.16, -0.022, h * 0.12, w * 0.22, h * 0.2, ir);
      add(
        new T.CircleGeometry(1, 3).rotateZ(-Math.PI / 2).rotateX(Math.PI / 2),
        flat('#ff5f8a'),
        ir,
        [0, -0.022, -h * 0.08],
        [0, 0, 0],
        [w * 0.4, 1, h * 0.34]
      );
    }
    if (pu === 'sq')
      add(new T.PlaneGeometry(1, 1).rotateX(Math.PI / 2), flat(P), ir, [0, -0.02, 0], [0, 0, 0], [w * 0.6, 1, h * 0.6]);
    d('#fff', -0.08 * ew, -0.03, h * 0.4, 0.07 * ew, 0.08 * eh);
    d('#fff', 0.08 * ew, -0.03, -h * 0.35, 0.035 * ew, 0.04 * eh);
    tube(
      Array.from({ length: 7 }, (_, i) => {
        const a = (Math.PI * i) / 6;
        return [Math.cos(a) * w * 1.08, -0.035, h * (0.28 + 0.75 * Math.sin(a)), (0.014 + 0.02 * Math.sin(a)) * la];
      }),
      ink,
      lg
    );
    if (!M || la > 1.5)
      tube(
        [
          [s * w * 0.9, -0.04, h * 0.35, 0.028 * la],
          [s * w * (1.22 + 0.08 * la), -0.02, h * 0.42 + tl * 0.1, 0.004],
        ],
        ink,
        lg
      );
    if (ld) {
      add(
        half,
        flat(sk),
        op,
        [0, -0.04, h * (1 - 2 * ld * 0.8) - h * 0.0],
        [0, 0, 0],
        [w * 1.1, 1, h * 0.95 + ld * 0.12]
      );
      tube(
        [
          [-w, -0.06, h * (1 - 1.6 * ld), 0.02],
          [0, -0.06, h * (1.05 - 1.6 * ld), 0.03],
          [w, -0.06, h * (1 - 1.6 * ld), 0.02],
        ],
        ink,
        op
      );
      lg.visible = false;
    }
    add(half, flat(sk), lid, [0, -0.065, -0.02], [0, 0, 0], [w * 1.12, 1, h * 1.12]);
    tube(
      [
        [-w * 1.05, -0.08, 0, 0.018],
        [0, -0.08, 0.03, 0.03],
        [w * 1.05, -0.08, 0, 0.018],
      ],
      ink,
      lid
    );
    tube(
      [
        [-w, -0.03, 0.08, 0.012],
        [-w * 0.4, -0.04, -0.1, 0.034],
        [w * 0.4, -0.04, -0.1, 0.034],
        [w, -0.03, 0.08, 0.012],
      ],
      ink,
      clo
    );
    tube(
      [
        [-w, -0.03, -0.1, 0.012],
        [-w * 0.4, -0.04, 0.13, 0.034],
        [w * 0.4, -0.04, 0.13, 0.034],
        [w, -0.03, -0.1, 0.012],
      ],
      ink,
      hap
    );
    const b = grp(BR, [s * 0.42, sf(0.42, 0.42) - 0.05, 0.38], [0, -s * bt, s * 0.3]);
    tube(
      [
        [-0.15, 0, -0.02, M ? 0.03 : 0.018],
        [0, -0.03, 0.03, M ? 0.042 : 0.026],
        [0.17, 0.03, -0.02, 0.012],
      ],
      hair,
      b
    );
    eyes.push({ s, lg, lv: !ld, op, ir, lid, clo, hap });
  }
  const my = sf(0, -0.52) - 0.03,
    mo = [];
  {
    const g = grp(H);
    tube(
      [
        [-0.13, my + 0.04, -0.53, 0.012],
        [-0.05, my, -0.58, 0.024],
        [0.05, my, -0.58, 0.024],
        [0.13, my + 0.04, -0.53, 0.012],
      ],
      flat('#5b1f26'),
      g
    );
    mo.push(g);
  }
  for (const [a, b] of [
    [0.07, 0.055],
    [0.12, 0.09],
    [0.15, 0.14],
  ]) {
    const g = grp(H, [0, my, -0.56], [-0.3, 0, 0]);
    add(C, flat('#5b1f26'), g, [0, 0, 0], [0, 0, 0], [a, 1, b]);
    add(C, flat('#e0756d'), g, [0, -0.01, -b * 0.45], [0, 0, 0], [a * 0.62, 1, b * 0.42]);
    mo.push(g);
  }
  addHair({ side, fringe, add, back, tip, hair, H, hat, ball, rnd, tube, HB, tor, k2 });
  addEars({ hat, r, grp, H, cone, hair, pink, tip, tube, ball, k2, gold, mat, skin });
  addHeadwear({ r, grp, H, cone, k2, ball, white, gold, add, tor, flat, dark, tube, k1, box, mat });
  const { F } = addFaceExtras({ r, sf, tube, dark, H, tor, grp, box, ball, mat, my, hair, gold, sphere, D, mats });
  const { sc2, cl, has } = addClothes({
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
  });
  const W = has('wide'),
    arms = [-1, 1].map((s) => {
      const A = grp(root),
        a = add(new T.BufferGeometry(), cl[sc2], A),
        h = grp(A);
      ball(0.17, [0, 0, 0.1], skin, h, [1, 0.62, 1.1]);
      [
        [-0.1, 0.2],
        [-0.035, 0.25],
        [0.035, 0.24],
        [0.1, 0.18],
      ].forEach(([x, l]) =>
        tube(
          [
            [x, 0, 0.17, 0.05],
            [x * 1.2, -0.02, 0.17 + l * 0.6, 0.052],
            [x * 1.3, -0.06, 0.17 + l, 0.03],
          ],
          skin,
          h
        )
      );
      tube(
        [
          [-s * 0.1, -0.02, 0.04, 0.05],
          [-s * 0.2, -0.06, 0.13, 0.055],
          [-s * 0.23, -0.08, 0.23, 0.03],
        ],
        skin,
        h
      );
      if (sc2 !== 's') tor(0.17, 0.055, [0, 0, -0.04], sc2 === 'w' ? k1 : k2, h);
      if (sc2 === 's') ball(0.34, [s * 0.72, -0.02, 0.2], k1, A, [1, 1, 1.1]);
      return { s, a, h, A };
    });
  const setArm = (i, e, w, rot) => {
    const { s, a, h } = arms[i];
    a.geometry.dispose();
    a.geometry = tubeGeo(
      [
        [s * 0.35, 0.02, 0.3, 0.18],
        [s * (M ? 0.78 : 0.68), 0, 0.28, 0.29],
        [...e, sc2 === 's' ? 0.2 : 0.25],
        [(e[0] + w[0]) / 2, (e[1] + w[1]) / 2, (e[2] + w[2]) / 2, W ? 0.3 : sc2 === 's' ? 0.17 : 0.22],
        [...w, W ? 0.32 : sc2 === 's' ? 0.14 : 0.18],
      ],
      7
    );
    h.position.set(...w);
    h.rotation.set(...rot);
  };
  function face(e, m) {
    const hp = e === 'y';
    eyes.forEach((q) => {
      q.op.visible = !hp && e !== 'x';
      q.lg.visible = q.lv && e !== 'h';
      q.hap.visible = hp;
      q.clo.visible = e === 'x';
      q.lid.visible = e === 'h';
      q.ir.position.set({ l: -0.065 * ew, r: 0.065 * ew }[e] ?? 0, 0, { d: -0.07 * eh, u: 0.06 * eh }[e] ?? 0);
    });
    mo.forEach((g, i) => (g.visible = i === m && F !== 'masker'));
  }
  return {
    root,
    HP,
    H,
    HB,
    BR,
    B,
    arms,
    setArm,
    face,
    eyeAt: [0, -0.9, -0.07],
    mouthAt: [0, -0.8, -0.62],
    browAt: [0, -0.95, 0.38],
  };
}
