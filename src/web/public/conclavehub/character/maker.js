import * as T from '../vendor/character-three.js';
import { buildCharacter } from './body.js';
import { V3, meshTools } from './mesh-tools.js';
import { DESK, drawRoom } from './desk.js';
import { ROOM, PAL } from './presets.js';
import { drawStill, SIZE as S } from './player.js';

const webp = async (canvas) => {
  const blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.8 });
  if (blob.type !== 'image/webp') throw new Error('This browser cannot make WebP images.');
  return blob;
};
const disposeScene = (scene) =>
  scene.traverse((o) => {
    o.geometry?.dispose();
    o.shadow?.dispose();
  });

/**
 * Draws one character. `res` is the pixels per layout unit; the layout stays in units of a SIZE-high picture and
 * carries `scale` when `res` is not 1. Below 1 it is a small meeting tile: poses that look alike share a picture.
 * Runs in a worker too (bake.js), except for `thumbBatch`.
 */
export async function bakeCharacter(
  recipe,
  { meetingCamera = false, staticOnly = false, thumbBatch = null, res = 1 } = {}
) {
  if (typeof OffscreenCanvas === 'undefined') throw new Error('This browser cannot make characters.');
  const canvas = typeof document === 'undefined' ? new OffscreenCanvas(1, 1) : document.createElement('canvas');
  const context = canvas.getContext('webgl2', { antialias: true, alpha: true, preserveDrawingBuffer: true });
  if (!context) throw new Error('Character creation needs WebGL 2.');
  const gl = new T.WebGLRenderer({ canvas, context, antialias: true, alpha: true, preserveDrawingBuffer: true });
  const mats = {};
  const { mat, flat, add, grp, ball, box, tubeGeo, tube, cone, tor, kit } = meshTools(mats);
  const build = (r) => buildCharacter(r, { mat, flat, add, grp, ball, box, cone, tor, tubeGeo, tube, mats });
  // Convert the Logitech C920e's published 78° diagonal FOV to a vertical FOV at 16:9.
  const webcamFov = (360 / Math.PI) * Math.atan(Math.tan((78 * Math.PI) / 360) / Math.hypot(16 / 9, 1));
  // Project extra rays horizontally so wider tiles can crop a real view of the same scene.
  const viewWidth = meetingCamera ? Math.round(S * 2.5) : S;
  const centerOffset = (viewWidth - S) / 2;
  gl.setPixelRatio(1);
  const pxWidth = viewWidth * res;
  const pxHeight = S * res;
  // Reading a picture back from the GPU is the slow part, so a bake draws many, one per row, and reads them together.
  const rows = staticOnly || thumbBatch ? 1 : Math.max(1, Math.floor(3200 / pxHeight));
  gl.setSize(pxWidth, pxHeight * rows, false);
  const useRow = (row) => {
    const y = (rows - 1 - row) * pxHeight; // WebGL counts from the bottom
    gl.setViewport(0, y, pxWidth, pxHeight);
    gl.setScissor(0, y, pxWidth, pxHeight);
    gl.setScissorTest(true);
  };
  gl.shadowMap.enabled = true;
  gl.shadowMap.type = T.PCFShadowMap;
  gl.setClearColor(0, 0);
  gl.autoClear = false;
  const lights = (sc, amb = 1.7) => {
    sc.add(new T.HemisphereLight('#eaf1ff', '#e6c3ae', amb));
    const sun = new T.DirectionalLight('#fff0d8', 2.1);
    sun.position.set(-3, 4.5, 8);
    sun.castShadow = true;
    sun.shadow.mapSize.set(512, 512);
    Object.assign(sun.shadow.camera, { left: -4, right: 4, top: 4, bottom: -4 });
    sun.shadow.bias = -0.002;
    sun.shadow.normalBias = 0.03;
    sc.add(sun);
    const rim = new T.DirectionalLight('#ffc69a', 1.1);
    rim.position.set(4, 3, -4);
    sc.add(rim);
  };
  const sc = new T.Scene();
  lights(sc);
  const cam = new T.PerspectiveCamera(meetingCamera ? webcamFov : 34.5, viewWidth / S, 1, 30);
  cam.position.set(0, 1.95, meetingCamera ? 7.3 : 8.6);
  cam.rotation.x = -0.05;
  const occM = new T.MeshBasicMaterial({ colorWrite: false, side: T.DoubleSide });

  async function bakeRoom(n) {
    const rs = new T.Scene(),
      R0 = ROOM[n],
      r = { w: [R0[0], R0[1]], f: R0[2], sky: R0[3] },
      o = new T.Group();
    o.rotation.x = -Math.PI / 2;
    if (meetingCamera) {
      o.position.set(0, -2.5, -2);
      o.scale.setScalar(1.7);
    }
    rs.add(o);
    rs.add(new T.HemisphereLight('#fff', '#c9b0a0', 1.9));
    const sun = new T.DirectionalLight('#fff0d8', 1.9);
    sun.position.set(-2, 6, 9);
    sun.castShadow = true;
    sun.shadow.mapSize.set(512, 512);
    Object.assign(sun.shadow.camera, { left: -6, right: 6, top: 6, bottom: -6 });
    sun.shadow.bias = -0.002;
    sun.shadow.normalBias = 0.04;
    rs.add(sun);
    box([7.6, 6.4, 0.2], [0, 0, -0.1], mat(r.f), o);
    box([7.6, 0.2, 6], [0, 3.1, 2.9], mat(r.w[0]), o);
    box([0.2, 6.2, 6], [-3.35, 0.1, 2.9], mat(r.w[1]), o);
    box([7, 0.12, 0.22], [0, 2.96, 0.11], mat('#f3ead6'), o);
    box([0.2, 6.2, 6], [3.35, 0.1, 2.9], mat(r.w[1]), o);
    drawRoom(kit('#e0956a'), o, R0.slice(4));
    const c = meetingCamera ? cam : new T.PerspectiveCamera(46, 1, 0.1, 40);
    if (meetingCamera) {
      box([7.6, 6.4, 0.2], [0, 0, 4.5], mat('#eeeae1'), o);
    } else {
      c.position.set(0, 1.95, 4.6);
      c.rotation.x = -0.02;
    }
    useRow(0);
    gl.setClearColor(r.sky, 1);
    gl.clear();
    gl.render(rs, c);
    gl.setClearColor(0, 0);
    const k = new OffscreenCanvas(pxWidth, pxHeight),
      g = k.getContext('2d');
    g.scale(res, res);
    if (meetingCamera) g.drawImage(gl.domElement, 0, 0, pxWidth, pxHeight, 0, 0, viewWidth, S);
    else {
      g.filter = 'blur(1.6px)';
      g.drawImage(gl.domElement, 0, 0, pxWidth, pxHeight, -6, -6, viewWidth + 12, S + 12);
      g.filter = 'none';
    }
    g.globalAlpha = 0.14;
    g.fillStyle = r.sky;
    g.fillRect(0, 0, viewWidth, S);
    try {
      return await webp(k);
    } finally {
      disposeScene(rs);
    }
  }
  const lp = (a, b, t) => a.map((v, i) => (Array.isArray(v) ? lp(v, b[i], t) : v + (b[i] - v) * t)),
    ez = (t) => t * t * (3 - 2 * t);
  const mir = ([e, w, q]) => [
    [-e[0], e[1], e[2]],
    [-w[0], w[1], w[2]],
    [q[0], -q[1], -q[2]],
  ];
  const REST = [
    [1.1, -0.35, -0.25],
    [0.5, -0.95, -0.38],
    [1.35, 0, 0.9],
  ];
  const ARM = {
    talk: (t, s = Math.sin(t * 6.283)) => [
      [1.28, -0.45, -0.15],
      [1.32 + 0.1 * s, -0.95, 0.45 + 0.16 * s],
      [0.45, 0.25 + 0.3 * s, -0.2],
    ],
    type: (t, s = Math.sin(t * 6.283)) => [
      [1.15, -0.5, -0.2],
      [0.35, -1.1, -0.28 + 0.05 * s],
      [1.4, 0, 0.4],
    ],
    up: (t, s = Math.sin(t * 6.283)) => [
      [1.4, -0.2, 0.5],
      [1.5 + 0.07 * s, -0.45, 1.55],
      [0.1, 0.1 + 0.3 * s, 0],
    ],
    cheer: (t, s = Math.sin(t * 6.283)) => [
      [1.35, -0.2, 0.5],
      [1.45 + 0.05 * s, -0.4, 1.35 + 0.12 * s],
      [0, 0.25 + 0.15 * s, 0],
    ],
    chin: (t, s = Math.sin(t * 6.283)) => [
      [1.05, -0.75, -0.25],
      [0.22, -1.16, 0.4 + 0.015 * s],
      [0.45, -0.5, 0.3],
    ],
  };
  const TR = 8,
    LN = { talk: 12, type: 8, up: 10, cheer: 10, chin: 6 },
    USE = [
      ['type', 'cheer', 'chin'],
      ['talk', 'type', 'up', 'cheer'],
    ];
  const HEAD = [
      ...[-6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6].map((y) => [y * 0.065, 0.02]),
      [0, 0.075],
      [0, 0.13],
      [0, 0.18],
    ],
    EV = ['l', 'r', 'd', 'u', 'h', 'x', 'y'],
    EW = 156,
    EH = 70,
    MW = 64,
    MH = 36,
    BW = 170,
    BH = 44;
  async function bake(r) {
    const ch = build(r),
      c2 = PAL[r.pal][3];
    sc.add(ch.root);
    const W = 2048,
      parts = [],
      tmp = new OffscreenCanvas(pxWidth, pxHeight * rows),
      tg = tmp.getContext('2d', { willReadFrequently: true });
    let x = 0,
      y = 0,
      h = 0,
      row = -1,
      waiting = [];
    const dk = grp(ch.root),
      lap = grp(ch.root, [0, -1.42, -0.5]),
      lid = grp(lap),
      metal = mat('#a9b6c8');
    box([1.5, 0.95, 0.06], [0, 0, 0.03], metal, lap);
    box([1.5, 0.06, 0.82], [0, -0.46, 0.42], metal, lid, [0.28, 0, 0]);
    ball(0.11, [0, -0.5, 0.5], mat(c2), lid, [1, 0.3, 1]);
    box(
      [meetingCamera ? 16 : 9, 2.2, 0.3],
      [0, -1.5, -0.66],
      mat('#' + new T.Color(ROOM[r.room][2]).lerp(new T.Color('#c99a62'), 0.55).getHexString()),
      dk
    );
    const K = kit(c2);
    [
      [r.d1, -1.72, -1.1, -0.15],
      [r.d2, 1.72, -1.1, 0.15],
      [r.d3, 1.3, -1.85, 0],
    ].forEach(([k, px, py, rz]) => DESK.get(k)(grp(dk, [px, py, -0.51], [0, 0, rz]), K));
    const all = [ch.HP, ch.B, ch.arms[0].A, ch.arms[1].A, dk, lap];
    const vis = (l) => all.forEach((o) => (o.visible = l.includes(o)));
    const readRows = () => {
      if (row < 0) return;
      tg.clearRect(0, 0, tmp.width, tmp.height);
      tg.drawImage(gl.domElement, 0, 0);
      for (const cut of waiting) cut();
      waiting = [];
      row = -1;
    };
    const shot = (show, occ = [], sameShadow = false) => {
      gl.shadowMap.autoUpdate = !sameShadow;
      if (row === rows - 1) readRows();
      useRow(++row);
      gl.clear();
      if (occ.length) {
        vis(occ);
        sc.overrideMaterial = occM;
        gl.render(sc, cam);
        sc.overrideMaterial = null;
      }
      vis(show);
      gl.render(sc, cam);
    };
    /** The last shot's rectangle; filled in by readRows, and left empty when the shot shows nothing. */
    const put = (R) => {
      const o = [];
      const top = row * pxHeight;
      waiting.push(() => {
        let [bx, by, w, hh] = R || [0, 0, 0, 0];
        if (!R) {
          const d = tg.getImageData(0, top, pxWidth, pxHeight).data;
          let a = pxWidth,
            b = pxHeight,
            c = -1,
            e = -1;
          for (let j = 0; j < pxHeight; j++)
            for (let i = 0; i < pxWidth; i++)
              if (d[(j * pxWidth + i) * 4 + 3] > 4) {
                if (i < a) a = i;
                if (i > c) c = i;
                if (j < b) b = j;
                if (j > e) e = j;
              }
          if (c < 0) return;
          bx = Math.max(0, a - 1) / res;
          by = Math.max(0, b - 1) / res;
          w = Math.min(pxWidth, c + 2) / res - bx;
          hh = Math.min(pxHeight, e + 2) / res - by;
        }
        const c = new OffscreenCanvas(w * res, hh * res);
        c.getContext('2d').drawImage(tmp, bx * res, top + by * res, c.width, c.height, 0, 0, c.width, c.height);
        o.push(0, 0, w, hh, bx - centerOffset, by);
        parts.push([o, c]);
      });
      return o;
    };
    const P = { ...(res !== 1 && { scale: res }), heads: [], arm: [{}, {}] };
    const pr = (v) => {
        sc.updateMatrixWorld(true);
        const q = V3(v).applyMatrix4(ch.H.matrixWorld).project(cam);
        return [((q.x + 1) / 2) * viewWidth, ((1 - q.y) / 2) * S];
      },
      rc = (v, w, hh) => {
        const p = pr(v);
        // On a whole pixel at any `res`.
        const snap = (v) => Math.round(v * res) / res;
        return [snap(p[0] - w / 2), snap(p[1] - hh / 2), snap(w), snap(hh)];
      };
    ch.HP.rotation.order = 'ZYX';
    ch.face('c', 0);

    // Lightweight static single-frame preview (~20ms vs ~200+ sprite frames for full animated bake).
    if (staticOnly) {
      ch.HP.rotation.set(0.02, 0, 0);
      ch.HB.visible = true;
      ch.BR.visible = true;
      ch.setArm(0, ...mir(REST));
      ch.setArm(1, ...REST);
      shot(all);
      readRows();
      const room = await bakeRoom(r.room);
      const background = await createImageBitmap(room);
      try {
        const outW = meetingCamera ? Math.round((S * 16) / 9) : S;
        const stillCanvas = new OffscreenCanvas(outW, S);
        const ctx = stillCanvas.getContext('2d');
        ctx.drawImage(background, 0, 0, outW, S);
        ctx.drawImage(tmp, (outW - viewWidth) / 2, 0, viewWidth, S);
        return { still: await webp(stillCanvas), room, staticOnly: true };
      } finally {
        background.close();
      }
    }

    shot([ch.B]);
    P.body = put();
    shot([dk]);
    P.desk = put();
    shot([lap]);
    P.lap = put();
    const alike = res < 1;
    for (const [i, [yaw, pitch]] of HEAD.entries()) {
      if (alike && i % 2 && i < HEAD.length - 1) {
        P.heads.push(null); // filled in from its neighbour below
        continue;
      }
      ch.HP.rotation.set(pitch, 0, yaw);
      const o = {};
      ch.HB.visible = false;
      ch.BR.visible = false;
      ch.face('c', 0);
      shot([ch.HP]);
      o.f = put();
      const er = rc(ch.eyeAt, EW, EH),
        mr = rc(ch.mouthAt, MW, MH),
        br = rc(ch.browAt, BW, BH);
      o.e = {};
      for (const v of EV) {
        ch.face(v, 0);
        shot([ch.HP], [], true);
        o.e[v] = put(er);
      }
      o.m = [0, 1, 2, 3].map((m) => {
        ch.face('c', m);
        shot([ch.HP], [], true);
        return put(mr);
      });
      ch.BR.visible = true;
      const hid = ch.H.children.filter((c) => c !== ch.BR);
      const was = hid.map((c) => c.visible);
      hid.forEach((c) => (c.visible = false));
      shot([ch.HP]);
      hid.forEach((c, i) => (c.visible = was[i]));
      o.b = put();
      {
        const H = ch.H.children.filter((c) => c !== ch.HB),
          w2 = H.map((c) => c.visible);
        H.forEach((c) => (c.visible = false));
        ch.HB.visible = true;
        shot([ch.HP]);
        H.forEach((c, i) => (c.visible = w2[i]));
        o.k = put();
      }
      P.heads.push(o);
    }
    ch.HP.rotation.set(0.02, 0, 0);
    ch.HB.visible = ch.BR.visible = true;
    for (const i of [0, 1]) {
      const set = (p) => {
        const q = i ? p : mir(p);
        ch.setArm(i, ...q);
      };
      const A = ch.arms[i].A,
        go = (p) => {
          set(p);
          shot([A], [ch.B]);
          return put();
        };
      P.arm[i].rest = [go(REST)];
      for (const k of USE[i]) {
        const frames = (length, pose) => {
          const list = [];
          for (let j = 0; j < length; j++) list.push(alike && j % 2 ? list[j - 1] : go(pose(j)));
          return list;
        };
        P.arm[i][k + '0'] = frames(TR, (j) => lp(REST, ARM[k](0), ez((j + 1) / (TR + 1))));
        P.arm[i][k] = frames(LN[k], (j) => ARM[k](j / LN[k]));
      }
    }
    readRows();
    const orNull = (o) => (o.length ? o : null);
    for (const k of ['body', 'desk', 'lap']) P[k] = orNull(P[k]);
    for (const o of P.heads) {
      if (!o) continue;
      for (const k of ['f', 'b', 'k']) o[k] = orNull(o[k]);
      for (const k of EV) o.e[k] = orNull(o.e[k]);
      o.m = o.m.map(orNull);
    }
    P.heads = P.heads.map((o, i) => o ?? P.heads[i < 6 ? i + 1 : i - 1]);
    for (const arm of P.arm) for (const k in arm) arm[k] = arm[k].map(orNull);
    parts.sort((a, b) => b[0][3] - a[0][3]);
    const gap = 2 / res;
    for (const [o] of parts) {
      if (x + o[2] > W) {
        x = 0;
        y += h + gap;
        h = 0;
      }
      o[0] = x;
      o[1] = y;
      x += o[2] + gap;
      h = Math.max(h, o[3]);
    }
    const H2 = y + h,
      out = new OffscreenCanvas(W * res, Math.ceil(H2 * res)),
      og = out.getContext('2d');
    parts.forEach(([o, c]) => og.drawImage(c, o[0] * res, o[1] * res));
    const room = await bakeRoom(r.room);
    const sheet = await webp(out);
    const img = await createImageBitmap(sheet);
    try {
      const background = await createImageBitmap(room);
      try {
        const still = new OffscreenCanvas(meetingCamera ? Math.round((256 * 16) / 9) : 256, 256);
        const ctx = still.getContext('2d');
        drawStill(ctx, P, img, background);
        return { sheet, room, still: await webp(still), layout: P };
      } finally {
        background.close();
      }
    } finally {
      img.close();
    }
  }

  async function renderThumbs(batch) {
    const { partKey, values, size = 112, onThumb, signal } = batch;
    gl.shadowMap.enabled = false;
    gl.setPixelRatio(1);
    gl.setSize(size, size);
    const results = {};
    const tCam = new T.PerspectiveCamera(34, 1, 0.1, 40);
    const c2 = PAL[recipe.pal]?.[3] ?? '#e0956a';
    const K = kit(c2);

    for (let idx = 0; idx < values.length; idx++) {
      if (signal?.aborted) break;
      const val = values[idx];
      let url = '';
      if (partKey === 'room') {
        const rs = new T.Scene();
        const R0 = ROOM[val];
        const r = { w: [R0[0], R0[1]], f: R0[2], sky: R0[3] };
        const o = new T.Group();
        o.rotation.x = -Math.PI / 2;
        rs.add(o);
        rs.add(new T.HemisphereLight('#fff', '#c9b0a0', 1.9));
        const sun = new T.DirectionalLight('#fff0d8', 1.9);
        sun.position.set(-2, 6, 9);
        rs.add(sun);
        box([7.6, 6.4, 0.2], [0, 0, -0.1], mat(r.f), o);
        box([7.6, 0.2, 6], [0, 3.1, 2.9], mat(r.w[0]), o);
        box([0.2, 6.2, 6], [-3.35, 0.1, 2.9], mat(r.w[1]), o);
        box([7, 0.12, 0.22], [0, 2.96, 0.11], mat('#f3ead6'), o);
        box([0.2, 6.2, 6], [3.35, 0.1, 2.9], mat(r.w[1]), o);
        drawRoom(K, o, R0.slice(4));
        const rc = new T.PerspectiveCamera(48, 1, 0.1, 40);
        rc.position.set(0, 1.95, 4.6);
        rc.rotation.x = -0.02;
        gl.setClearColor(r.sky, 1);
        gl.clear();
        gl.render(rs, rc);
        gl.setClearColor(0, 0);
        url = gl.domElement.toDataURL('image/webp', 0.78);
        disposeScene(rs);
      } else if (partKey.startsWith('d')) {
        const ds = new T.Scene();
        lights(ds, 1.9);
        const root = new T.Group();
        root.rotation.x = -Math.PI / 2;
        ds.add(root);
        const fn = DESK.get(val);
        if (fn) fn(grp(root), K);
        ds.updateMatrixWorld(true);
        const bb = new T.Box3().setFromObject(root);
        const center = bb.getCenter(new T.Vector3());
        const sphere = bb.getBoundingSphere(new T.Sphere());
        const dist = Math.max(1.4, (sphere.radius || 0.5) * 3.15);
        tCam.position.set(center.x + dist * 0.52, center.y + dist * 0.42, center.z + dist * 0.86);
        tCam.lookAt(center);
        gl.setClearColor(0, 0);
        gl.clear();
        gl.render(ds, tCam);
        url = gl.domElement.toDataURL('image/webp', 0.78);
        disposeScene(ds);
      } else {
        const cs = new T.Scene();
        lights(cs, 1.8);
        const nextR = { ...recipe, [partKey]: val };
        // Keep accessories out of the way when previewing hair/eyes/shape/outfit, unless previewing that accessory itself.
        if (partKey === 'hair' || partKey === 'shape' || partKey === 'eyes') {
          nextR.head = 'tidak ada';
          nextR.ears = 'tidak ada';
          if (partKey !== 'face') nextR.face = 'tidak ada';
        }
        const ch = build(nextR);
        ch.HP.rotation.set(0.02, 0, 0);
        ch.HB.visible = true;
        ch.BR.visible = true;
        ch.face('c', 0);
        ch.setArm(0, ...mir(REST));
        ch.setArm(1, ...REST);
        cs.add(ch.root);
        if (partKey === 'eyes' || partKey === 'face' || partKey === 'shape') {
          tCam.position.set(0, 1.84, 4.05);
          tCam.lookAt(0, 1.8, 0);
        } else if (partKey === 'outfit') {
          tCam.position.set(0, 0.85, 5.15);
          tCam.lookAt(0, 0.65, 0);
        } else if (partKey === 'back') {
          ch.root.rotation.y = Math.PI * 0.82;
          tCam.position.set(0, 1.48, 6.2);
          tCam.lookAt(0, 1.32, 0);
        } else {
          // hair, ears, head, base
          tCam.position.set(0, 2.06, 5.25);
          tCam.lookAt(0, 1.94, 0);
        }
        gl.setClearColor(0, 0);
        gl.clear();
        gl.render(cs, tCam);
        url = gl.domElement.toDataURL('image/webp', 0.78);
        disposeScene(cs);
      }
      if (url) {
        results[val] = url;
        onThumb?.(val, url);
      }
      // Yield every 3 thumbnails so the editor UI remains silky responsive.
      if (idx % 3 === 2) await new Promise((r) => setTimeout(r, 0));
    }
    return results;
  }

  try {
    if (thumbBatch) return await renderThumbs(thumbBatch);
    return await bake(recipe);
  } finally {
    disposeScene(sc);
    Object.values(mats).forEach((material) => material.dispose());
    occM.dispose();
    gl.dispose();
    gl.forceContextLoss();
  }
}

export async function renderPartThumbnails(recipe, partKey, values, opts = {}) {
  return bakeCharacter(recipe, { thumbBatch: { partKey, values, ...opts } });
}
