/**
 * @fileoverview Small shapes and materials every part of the 3D avatar is built from.
 */
import * as T from '../vendor/character-three.js';

export const V3 = (a) => new T.Vector3(...a);

/** `mats` collects the materials, so the caller can dispose them all at the end. */
export function meshTools(mats) {
  const mat = (c, o = {}) =>
    (mats[c + JSON.stringify(o)] ??= new T.MeshLambertMaterial({ color: c, flatShading: true, ...o }));
  const flat = (c) => (mats['f' + c] ??= new T.MeshBasicMaterial({ color: c, side: T.DoubleSide }));
  const add = (geo, m, par, loc = [0, 0, 0], rot = [0, 0, 0], sc = [1, 1, 1]) => {
    const o = new T.Mesh(geo, m);
    o.position.set(...loc);
    o.rotation.order = 'ZYX';
    o.rotation.set(...rot);
    o.scale.set(...sc);
    o.castShadow = !m.isMeshBasicMaterial;
    o.receiveShadow = o.castShadow;
    par.add(o);
    return o;
  };
  const grp = (par, loc = [0, 0, 0], rot = [0, 0, 0]) => {
    const g = new T.Group();
    g.position.set(...loc);
    g.rotation.order = 'ZYX';
    g.rotation.set(...rot);
    par.add(g);
    return g;
  };
  const ball = (r, loc, m, par, sc, d = 1) => add(new T.IcosahedronGeometry(r, d), m, par, loc, [0, 0, 0], sc);
  const box = (s, loc, m, par, rot) => add(new T.BoxGeometry(...s), m, par, loc, rot);
  const cone = (r, h, loc, m, par, rot, n = 5, r2 = 0) =>
    add(new T.CylinderGeometry(r2, r, h, n).rotateX(Math.PI / 2), m, par, loc, rot);
  const tor = (R, r, loc, m, par, rot, sc) => add(new T.TorusGeometry(R, r, 5, 14), m, par, loc, rot, sc);
  function tubeGeo(pts, k = 6) {
    // clamped cubic B-spline, tapered
    const p = [pts[0], pts[0], ...pts, pts.at(-1), pts.at(-1)],
      S = [];
    for (let i = 0; i < p.length - 3; i++)
      for (let j = 0; j < 3; j++) {
        const t = j / 3,
          b = [
            (1 - t) ** 3 / 6,
            (3 * t ** 3 - 6 * t * t + 4) / 6,
            (-3 * t ** 3 + 3 * t * t + 3 * t + 1) / 6,
            t ** 3 / 6,
          ];
        S.push([0, 1, 2, 3].map((q) => b.reduce((a, w, e) => a + w * p[i + e][q], 0)));
      }
    S.push(pts.at(-1));
    const pos = [],
      idx = [];
    let up = new T.Vector3(0.3, 0.9, 0.2);
    S.forEach((s, i) => {
      const a = V3(S[Math.max(0, i - 1)].slice(0, 3)),
        b = V3(S[Math.min(S.length - 1, i + 1)].slice(0, 3)),
        d = b.sub(a).normalize(),
        u = up.clone().addScaledVector(d, -up.dot(d)).normalize(),
        w = d.clone().cross(u);
      up = u;
      for (let j = 0; j < k; j++) {
        const an = (j / k) * 6.283,
          c = Math.cos(an) * s[3],
          e = Math.sin(an) * s[3];
        pos.push(s[0] + u.x * c + w.x * e, s[1] + u.y * c + w.y * e, s[2] + u.z * c + w.z * e);
      }
    });
    for (let i = 0; i < S.length - 1; i++)
      for (let j = 0; j < k; j++) {
        const a = i * k + j,
          b = i * k + ((j + 1) % k);
        idx.push(a, b, a + k, b, b + k, a + k);
      }
    const c0 = pos.length / 3;
    pos.push(...S[0].slice(0, 3), ...S.at(-1).slice(0, 3));
    const L = (S.length - 1) * k;
    for (let j = 0; j < k; j++) idx.push(c0, (j + 1) % k, j, c0 + 1, L + j, L + ((j + 1) % k));
    const g = new T.BufferGeometry();
    g.setAttribute('position', new T.Float32BufferAttribute(pos, 3));
    g.setIndex(idx);
    g.computeVertexNormals();
    return g;
  }
  const tube = (pts, m, par) => add(tubeGeo(pts), m, par);

  const kit = (c2) => ({
    c2,
    m: mat,
    f: flat,
    ball,
    box,
    cone,
    tor,
    tube,
    grp,
    add,
    cyl: (a, b, h, n) => new T.CylinderGeometry(a, b, h, n).rotateX(Math.PI / 2),
  });
  return { mat, flat, add, grp, ball, box, cone, tor, tubeGeo, tube, kit };
}
export const warp = (geo, f) => {
  const a = geo.attributes.position;
  for (let i = 0; i < a.count; i++) a.setXYZ(i, ...f(a.getX(i), a.getY(i), a.getZ(i)));
  geo.computeVertexNormals();
  return geo;
};
export const uv = (n, m) => new T.SphereGeometry(1, n, m).rotateX(Math.PI / 2);
export const cut = (geo, drop) => {
  const g = geo.index ? geo.toNonIndexed() : geo,
    a = g.attributes.position,
    out = [];
  for (let i = 0; i < a.count; i += 3) {
    const t = [0, 1, 2].map((j) => [a.getX(i + j), a.getY(i + j), a.getZ(i + j)]);
    if (!t.some((p) => drop(...p))) out.push(...t.flat());
  }
  const r = new T.BufferGeometry();
  r.setAttribute('position', new T.Float32BufferAttribute(out, 3));
  r.computeVertexNormals();
  return r;
};
export const rngOf = (s) => {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h ^= h >>> 13;
    return ((h >>> 0) % 1e6) / 1e6;
  };
};
export const cy = (a, b, h, n = 10) => new T.CylinderGeometry(a, b, h, n).rotateX(Math.PI / 2);
