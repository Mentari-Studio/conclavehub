import { html, useEffect, useRef, useState } from '../vendor/htm-preact-standalone-3.1.1.js';
import { api, errorText } from '../api.js';
import { uiConfirm } from '../modal.js';
import { characterAssetUrl } from './assets.js';
import { bake } from './bake.js';
import { create, SIZE } from './player.js';
import { EYES, HAIR, OUTFIT, PAL, PRESETS, ROOM, SKIN, randomRecipe, recipeForId } from './presets.js';

const groups = [
  [
    'Face',
    [
      ['base', 'Base'],
      ['shape', 'Face shape'],
      ['skin', 'Skin'],
      ['eyes', 'Eyes'],
    ],
  ],
  ['Hair', [['hair', 'Hairstyle']]],
  [
    'Clothes',
    [
      ['outfit', 'Outfit'],
      ['pal', 'Color palette'],
    ],
  ],
  [
    'Accessories',
    [
      ['ears', 'Ears'],
      ['head', 'Headwear'],
      ['face', 'Face accessory'],
      ['back', 'Back accessory'],
    ],
  ],
  ['Room', [['room', 'Background']]],
  [
    'Desk',
    [
      ['d1', 'Left side'],
      ['d2', 'Right side'],
      ['d3', 'Front'],
    ],
  ],
];

const desk =
  'Plant|Monstera|Cactus|Mug|Books|Lamp|Photo frame|Pencils|Clock|Rubber duck|Speaker|Cupcake|Puzzle cube|Globe|Notebook|Cat|Donut|Bubble tea|Dice|Candle|Dinosaur|Thermos|Bottle|Camera|Radio|Crystal|Robot|Ramen|Trophy|Rocket'.split(
    '|'
  );
const labels = {
  base: ['Feminine', 'Masculine'],
  shape: ['Round', 'Oval', 'Angular', 'Square', 'Heart'],
  skin: ['Fair', 'Peach', 'Honey', 'Tan', 'Brown', 'Deep brown'],
  hair: 'Long straight|Long waves|Hime|Bob|Side bob|High pigtails|Low pigtails|Ponytail|Side ponytail|Low ponytail|Bun|Double buns|Single braid|Double braids|Ringlets|Side fringe|Long side fringe|Wolf cut|Mullet|Short sweep|Short part|Buzz cut|Quiff|Spiky|Tall spikes|Undercut|Curly|Afro|Samurai|Curly ponytail'.split(
    '|'
  ),
  eyes: 'Round|Big|Small|Dot|Sharp|Hawk|Soft|Sleepy|Downturned|Cat|Snake|Dragon|Star|Heart|Plus|Ring|Robot|Blank|Tall|Wide|Curled lashes|Thick lashes|Plain|Stern|Gentle|Sly|Amazed|Fierce|Worried|Calm'.split(
    '|'
  ),
  outfit:
    'Hoodie|Sailor|Suit|Kimono|Yukata|Kebaya|Batik|T-shirt|Polo|Dress shirt|Sweater|Cardigan|Leather jacket|Bomber|Varsity|Lab coat|Nurse|Chef|Barista|Maid|Waiter|Overalls|Ninja|Knight|Wizard|Prince|Idol|Astronaut|Cyber|Silat'.split(
      '|'
    ),
  pal: 'Tea|Sea|Sakura|Sunset|Forest|Night|Charcoal|Blond|Silver|Red|Grape|Mint'.split('|'),
  ears: 'None|Cat|Fox|Wolf|Rabbit|Dog|Mouse|Bear|Devil|Oni|Dragon|Ram|Elf|Unicorn|Axolotl'.split('|'),
  head: 'None|Bow|Headband|Flower|Crown|Halo|Headphones|Goggles|Beret|Beanie|Cap|Chef hat|Witch hat|Pirate hat|Nurse cap'.split(
    '|'
  ),
  face: 'None|Round glasses|Square glasses|Sunglasses|Monocle|Mask|Eye patch|Bandage|Freckles|Visor|Mustache|Beard'.split(
    '|'
  ),
  back: 'None|Angel wings|Bat wings|Fairy wings|Sword|Cape|Backpack'.split('|'),
  room: 'Bedroom|Blue bedroom|Office|Night office|Meeting room|Library|Café|Bakery|Game room|Streaming studio|Music studio|Greenhouse|City balcony|Beach|Mountains|Log cabin|Winter|Sakura|Dojo|Temple|Castle|Wizard tower|Outer space|Lab|Server room|Classroom|Gallery|Aquarium|Living room|Kitchen'.split(
    '|'
  ),
  d1: desk,
  d2: desk,
  d3: PRESETS.d3.map((name) => desk[PRESETS.d1.indexOf(name)]),
};

// Game-style subcategories for large item pools so users browse visually without scrolling huge walls.
const SUBCATS = {
  hair: [
    ['All', () => true],
    ['Long', (v) => ['long', 'wave', 'drill', 'drillpony'].includes(HAIR[v]?.[1])],
    ['Bob & Medium', (v) => ['bob', 'wolf'].includes(HAIR[v]?.[1])],
    [
      'Updos & Braids',
      (v) =>
        ['twin', 'twinlow', 'pony', 'sidepony', 'lowpony', 'onebun', 'buns', 'braid', 'braids'].includes(HAIR[v]?.[1]),
    ],
    ['Short & Spiky', (v) => ['none', 'spikes', 'undercut'].includes(HAIR[v]?.[1])],
  ],
  eyes: [
    ['All', () => true],
    [
      'Classic',
      (v) => ['Bulat', 'Besar', 'Kecil', 'Titik', 'Tinggi', 'Lebar', 'Lentik', 'Tebal', 'Polos', 'Tenang'].includes(v),
    ],
    ['Sharp & Fierce', (v) => ['Tajam', 'Elang', 'Kucing', 'Ular', 'Naga', 'Tegas', 'Licik', 'Galak'].includes(v)],
    ['Cute & Special', (v) => ['Bintang', 'Hati', 'Plus', 'Cincin', 'Robot', 'Kagum', 'Kosong'].includes(v)],
    ['Soft & Sleepy', (v) => ['Sayu', 'Mengantuk', 'Turun', 'Lembut', 'Cemas'].includes(v)],
  ],
  outfit: [
    ['All', () => true],
    [
      'Casual',
      (v) =>
        ['Hoodie', 'Kaos', 'Polo', 'Sweter', 'Kardigan', 'Jaket kulit', 'Bomber', 'Varsity', 'Overall'].includes(v),
    ],
    ['Formal & School', (v) => ['Sailor', 'Jas', 'Kemeja', 'Pangeran'].includes(v)],
    ['Traditional', (v) => ['Kimono', 'Yukata', 'Kebaya', 'Batik', 'Silat'].includes(v)],
    ['Work & Uniform', (v) => ['Jas lab', 'Perawat', 'Koki', 'Barista', 'Maid', 'Pelayan'].includes(v)],
    ['Fantasy & Sci-Fi', (v) => ['Ninja', 'Ksatria', 'Penyihir', 'Idol', 'Astronot', 'Siber'].includes(v)],
  ],
  room: [
    ['All', () => true],
    [
      'Cozy & Home',
      (v) =>
        ['Kamar', 'Kamar biru', 'Perpustakaan', 'Kafe', 'Toko roti', 'Kabin kayu', 'Ruang tamu', 'Dapur'].includes(v),
    ],
    [
      'Work & Studio',
      (v) =>
        [
          'Kantor',
          'Kantor malam',
          'Ruang rapat',
          'Ruang game',
          'Studio siar',
          'Studio musik',
          'Lab',
          'Server',
          'Kelas',
          'Galeri',
        ].includes(v),
    ],
    [
      'Nature',
      (v) => ['Rumah kaca', 'Balkon kota', 'Pantai', 'Gunung', 'Musim salju', 'Sakura', 'Akuarium'].includes(v),
    ],
    ['Fantasy & Space', (v) => ['Dojo', 'Kuil', 'Kastil', 'Menara sihir', 'Luar angkasa'].includes(v)],
  ],
  desk: [
    ['All', () => true],
    ['Plants', (v) => ['tanaman', 'monstera', 'kaktus'].includes(v)],
    ['Food & Drink', (v) => ['mug', 'kue', 'donat', 'boba', 'termos', 'botol', 'ramen'].includes(v)],
    [
      'Tech & Study',
      (v) => ['buku', 'lampu', 'pensil', 'jam', 'speaker', 'globe', 'catatan', 'kamera', 'radio'].includes(v),
    ],
    [
      'Fun & Pets',
      (v) =>
        ['foto', 'bebek', 'rubik', 'kucing', 'dadu', 'lilin', 'dino', 'kristal', 'robot', 'piala', 'roket'].includes(v),
    ],
  ],
};

const EMOJI_GLYPH = {
  ears: {
    'tidak ada': '∅',
    kucing: '🐱',
    rubah: '🦊',
    serigala: '🐺',
    kelinci: '🐰',
    anjing: '🐶',
    tikus: '🐭',
    beruang: '🐻',
    iblis: '😈',
    oni: '👹',
    naga: '🐉',
    domba: '🐏',
    elf: '🧝',
    unicorn: '🦄',
    axolotl: '🦎',
  },
  head: {
    'tidak ada': '∅',
    pita: '🎀',
    bando: '〰️',
    bunga: '🌸',
    mahkota: '👑',
    halo: '😇',
    headphone: '🎧',
    goggles: '🥽',
    baret: '🎨',
    kupluk: '🧶',
    topi: '🧢',
    'topi koki': '👨‍🍳',
    'topi penyihir': '🧙',
    'topi bajak laut': '🏴‍☠️',
    'topi perawat': '⛑️',
  },
  face: {
    'tidak ada': '∅',
    'kacamata bulat': '👓',
    'kacamata kotak': '🤓',
    'kacamata hitam': '🕶️',
    monokel: '🧐',
    masker: '😷',
    'penutup mata': '🏴‍☠️',
    plester: '🩹',
    bintik: '✨',
    visor: '🥽',
    kumis: '🥸',
    janggut: '🧔',
  },
  back: {
    'tidak ada': '∅',
    'sayap malaikat': '🪽',
    'sayap kelelawar': '🦇',
    'sayap peri': '🦋',
    pedang: '⚔️',
    jubah: '🦸',
    ransel: '🎒',
  },
  desk: {
    tanaman: '🪴',
    monstera: '🌿',
    kaktus: '🌵',
    mug: '☕',
    buku: '📚',
    lampu: '💡',
    foto: '🖼️',
    pensil: '✏️',
    jam: '⏰',
    bebek: '🦆',
    speaker: '🔊',
    kue: '🧁',
    rubik: '🧊',
    globe: '🌍',
    catatan: '📓',
    kucing: '🐱',
    donat: '🍩',
    boba: '🧋',
    dadu: '🎲',
    lilin: '🕯️',
    dino: '🦖',
    termos: '🫖',
    botol: '🧴',
    kamera: '📷',
    radio: '📻',
    kristal: '💎',
    robot: '🤖',
    ramen: '🍜',
    piala: '🏆',
    roket: '🚀',
  },
};

function HairSvg({ value, color, tip }) {
  const [fringe, back] = HAIR[value] ?? ['lurus', 'bob'];
  const backPath =
    back === 'long' || back === 'wave' || back === 'drill'
      ? 'M12 18 Q10 40 14 54 L46 54 Q50 40 48 18 Z'
      : back === 'twin' || back === 'twinlow'
        ? 'M15 20 Q8 34 10 52 L19 52 L21 30 L39 30 L41 52 L50 52 Q52 34 45 20 Z'
        : back === 'pony' || back === 'sidepony' || back === 'lowpony' || back === 'drillpony'
          ? 'M16 18 L44 18 L48 48 Q42 52 38 46 L38 28 L16 28 Z'
          : back === 'onebun'
            ? 'M22 6 A8 8 0 1 1 38 6 A8 8 0 1 1 22 6 M16 18 L44 18 L44 34 L16 34 Z'
            : back === 'buns'
              ? 'M10 10 A7 7 0 1 1 24 10 M36 10 A7 7 0 1 1 50 10 M16 18 L44 18 L44 34 L16 34 Z'
              : back === 'braid' || back === 'braids'
                ? 'M14 20 L18 54 L24 52 L22 26 L38 26 L36 52 L42 54 L46 20 Z'
                : back === 'spikes'
                  ? 'M12 24 L18 6 L25 18 L31 4 L37 18 L44 8 L48 24 L44 34 L16 34 Z'
                  : 'M15 20 Q14 36 18 42 L42 42 Q46 36 45 20 Z';
  const fringePath =
    fringe === 'belah'
      ? 'M15 18 Q24 10 30 20 Q36 10 45 18 L44 26 Q35 20 30 26 Q25 20 16 26 Z'
      : fringe === 'cepak'
        ? 'M17 16 Q30 11 43 16 L43 22 L17 22 Z'
        : fringe === 'afro'
          ? 'M8 26 A22 20 0 1 1 52 26 A22 20 0 1 1 8 26 Z'
          : 'M15 18 Q30 8 45 18 L45 28 Q30 23 15 28 Z';
  return html`<svg viewBox="0 0 60 60" aria-hidden="true">
    <path d=${backPath} fill=${color} />
    <circle cx="30" cy="31" r="13" fill=${tip} opacity="0.28" />
    <path d=${fringePath} fill=${color} />
  </svg>`;
}

function EyeSvg({ value, iris }) {
  const [w = 1, h = 1, tilt = 0, lid = 0, , pupil = 'o', brow = 0] = (EYES[value] ?? []).map((x) =>
    Number.isFinite(Number(x)) ? Number(x) : x
  );
  const rx = Math.round(13 * w);
  const ry = Math.round(10 * h * (1 - lid * 0.45));
  const rot = Math.round(-tilt * 22);
  const browY = 14 - Math.round(brow * 6);
  const pupilEl =
    pupil === 'slit'
      ? html`<ellipse cx="30" cy="34" rx="2.5" ry=${Math.max(4, ry - 2)} fill="currentColor" />`
      : pupil === 'star'
        ? html`<text x="30" y="38" text-anchor="middle" font-size="11" fill="currentColor">★</text>`
        : pupil === 'heart'
          ? html`<text x="30" y="38" text-anchor="middle" font-size="11" fill="currentColor">♥</text>`
          : pupil === 'plus'
            ? html`<text x="30" y="38" text-anchor="middle" font-size="12" fill="currentColor">+</text>`
            : pupil === 'sq'
              ? html`<rect x="25" y="29" width="10" height="10" rx="2" fill=${iris} />`
              : pupil === 'none'
                ? null
                : html`<circle cx="30" cy="34" r=${Math.max(3, Math.round(ry * 0.58))} fill=${iris} />
                    <circle cx="30" cy="34" r=${Math.max(2, Math.round(ry * 0.28))} fill="currentColor" />`;
  return html`<svg viewBox="0 0 60 60" aria-hidden="true">
    <path
      d=${`M14 ${browY} Q30 ${browY - 4} 46 ${browY + Math.round(brow * 5)}`}
      stroke="currentColor"
      stroke-width="3"
      fill="none"
      stroke-linecap="round"
    />
    <g transform=${`rotate(${rot} 30 34)`}>
      <ellipse cx="30" cy="34" rx=${rx} ry=${ry} fill="var(--ui-surface)" stroke="currentColor" stroke-width="2.5" />
      ${pupilEl}
      <circle cx="26" cy="31" r="2" fill="var(--ui-surface)" />
    </g>
  </svg>`;
}

function OutfitSvg({ value, pal, skin }) {
  const [, , main, accent] = pal;
  const spec = OUTFIT[value] ?? ['1', '1'];
  const pickC = (c) =>
    c === '1' ? main : c === '2' ? accent : c === 'w' ? 'var(--ui-surface)' : c === 's' ? skin : 'var(--ui-text)';
  const bodyC = pickC(spec[0]);
  const sleeveC = pickC(spec[1]);
  const extras = spec.slice(2);
  return html`<svg viewBox="0 0 60 60" aria-hidden="true">
    <path
      d="M10 22 L19 15 L41 15 L50 22 L46 38 L41 36 L41 52 L19 52 L19 36 L14 38 Z"
      fill=${sleeveC}
      stroke="currentColor"
      stroke-width="1.5"
    />
    <rect x="19" y="16" width="22" height="36" rx="3" fill=${bodyC} stroke="currentColor" stroke-width="1.5" />
    ${extras.includes('hood') && html`<path d="M19 16 Q30 7 41 16" fill="none" stroke=${accent} stroke-width="3" />`}
    ${extras.includes('tie') && html`<polygon points="28,18 32,18 33,38 30,43 27,38" fill=${accent} />`}
    ${extras.includes('bow') && html`<circle cx="30" cy="22" r="4" fill=${accent} />`}
    ${extras.includes('cross') && html`<path d="M21 17 L37 36 M39 17 L23 36" stroke=${accent} stroke-width="2.5" />`}
    ${extras.includes('apron') &&
    html`<rect x="22" y="25" width="16" height="26" rx="2" fill="var(--ui-surface)" opacity="0.92" />`}
    ${extras.includes('belt') && html`<rect x="19" y="38" width="22" height="4" fill=${accent} />`}
    ${extras.includes('gem') && html`<polygon points="30,22 34,27 30,32 26,27" fill=${accent} />`}
    ${extras.includes('stripe') && html`<rect x="19" y="29" width="22" height="5" fill=${accent} />`}
  </svg>`;
}

function RoomSvg({ value }) {
  const [wall = '#cbd5e1', side = '#94a3b8', floor = '#64748b', sky = '#e0f2fe'] = ROOM[value] ?? [];
  return html`<svg viewBox="0 0 60 60" aria-hidden="true">
    <rect x="0" y="0" width="60" height="38" fill=${wall} />
    <polygon points="0,0 12,8 12,38 0,46" fill=${side} />
    <rect x="0" y="38" width="60" height="22" fill=${floor} />
    <rect x="20" y="9" width="24" height="18" rx="2" fill=${sky} stroke=${side} stroke-width="2" />
    <line x1="32" y1="9" x2="32" y2="27" stroke=${side} stroke-width="1.5" />
  </svg>`;
}

function ShapeSvg({ value, skin }) {
  const paths = {
    bulat: 'M14 30 A16 16 0 1 1 46 30 A16 16 0 1 1 14 30 Z',
    lonjong: 'M16 30 A14 19 0 1 1 44 30 A14 19 0 1 1 16 30 Z',
    tajam: 'M15 24 Q15 12 30 12 Q45 12 45 24 L42 38 L30 50 L18 38 Z',
    kotak: 'M15 15 H45 V42 Q45 48 38 48 H22 Q15 48 15 42 Z',
    hati: 'M14 26 Q14 13 30 14 Q46 13 46 26 Q44 40 30 50 Q16 40 14 26 Z',
  };
  return html`<svg viewBox="0 0 60 60" aria-hidden="true">
    <path d=${paths[value] ?? paths.bulat} fill=${skin} stroke="currentColor" stroke-width="2" />
  </svg>`;
}

// Module-level cache of rendered real 3D WebGL thumbnails so switching tabs/subcategories is instant.
const thumbCache = new Map();
function thumbCacheKey(partKey, value, recipe) {
  if (partKey === 'room') return `room:${value}`;
  if (partKey.startsWith('d')) return `desk:${value}:${recipe.pal}`;
  if (partKey === 'outfit') return `outfit:${value}:${recipe.base}:${recipe.pal}:${recipe.skin}`;
  return `${partKey}:${value}:${recipe.base}:${recipe.pal}:${recipe.skin}:${partKey === 'hair' ? '' : recipe.hair}`;
}

function ItemThumb({ partKey, value, recipe, realUrl }) {
  const pal = PAL[recipe.pal] ?? PAL.Teh;
  const skin = SKIN[recipe.skin] ?? SKIN.Terang;
  if (partKey === 'skin') {
    return html`<div class="av-thumb"><span class="av-swatch" style=${{ background: SKIN[value] }}></span></div>`;
  }
  if (partKey === 'pal') {
    return html`<div class="av-thumb">
      <span class="av-pal-bars">
        ${(PAL[value] ?? []).map((c, idx) => html`<span key=${idx} style=${{ background: c }}></span>`)}
      </span>
    </div>`;
  }
  if (realUrl) {
    return html`<div class="av-thumb av-thumb-3d"><img src=${realUrl} alt="" loading="lazy" /></div>`;
  }
  if (partKey === 'room') return html`<div class="av-thumb"><${RoomSvg} value=${value} /></div>`;
  if (partKey === 'hair')
    return html`<div class="av-thumb"><${HairSvg} value=${value} color=${pal[0]} tip=${pal[1]} /></div>`;
  if (partKey === 'eyes') return html`<div class="av-thumb"><${EyeSvg} value=${value} iris=${pal[4]} /></div>`;
  if (partKey === 'outfit')
    return html`<div class="av-thumb"><${OutfitSvg} value=${value} pal=${pal} skin=${skin} /></div>`;
  if (partKey === 'shape') return html`<div class="av-thumb"><${ShapeSvg} value=${value} skin=${skin} /></div>`;
  if (partKey === 'base') {
    return html`<div class="av-thumb">
      <span class="av-glyph">${value === 'cewek' ? '👩' : '👨'}</span>
    </div>`;
  }
  const mapKey = partKey.startsWith('d') ? 'desk' : partKey;
  const glyph = EMOJI_GLYPH[mapKey]?.[value] ?? '✨';
  return html`<div class="av-thumb"><span class="av-glyph">${glyph}</span></div>`;
}

const encode = (blob) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

export function CharacterEditor({ agent, quality, onSaved, apiBase, assetUrlFn }) {
  const path = apiBase || `api/agents/${encodeURIComponent(agent.id)}/character`;
  const resolveAsset = assetUrlFn || ((name, hash) => characterAssetUrl(agent.id, name, hash));
  const [saved, setSaved] = useState(undefined);
  const [recipe, setRecipe] = useState(null);
  const [history, setHistory] = useState([]);
  const [baked, setBaked] = useState(null);
  const [staticPreview, setStaticPreview] = useState(null);
  const [animated, setAnimated] = useState(false); // static-first: lightweight & fast
  const [activeGroup, setActiveGroup] = useState('Face');
  const [subFilters, setSubFilters] = useState({});
  const [thumbTick, setThumbTick] = useState(0);
  const [bakeError, setBakeError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [previewError, setPreviewError] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  // Pressing Live preview asks for motion, also where avatars are normally shown as a still picture.
  const liveQuality = !quality || quality === 'avatar' ? 'medium' : quality;
  const canvas = useRef(null);
  const pending = useRef(Promise.resolve());

  useEffect(() => {
    let active = true;
    api(path)
      .then((r) => {
        if (!active) return;
        if (!r.ok) {
          if (r.status === 404 && apiBase) {
            throw new Error(
              'User 3D character route is not active on this running server yet — restart ConclaveHub to enable saving.'
            );
          }
          throw new Error(errorText(r, 'Could not load the 3D avatar.'));
        }
        setSaved(r.json.data);
        setRecipe(r.json.data?.recipe ?? recipeForId(agent.id));
      })
      .catch((err) => {
        if (active) setLoadError(err.message);
      });
    return () => {
      active = false;
    };
  }, [path]);

  const needsBake = !!recipe && recipe !== saved?.recipe;
  const fullDraft = baked?.recipe === recipe ? baked : null;
  const quickDraft = staticPreview?.recipe === recipe ? staticPreview : null;

  // Fast single-frame static bake when animated === false; full sprite-sheet bake when animated === true.
  useEffect(() => {
    if (!recipe) return;
    if (!needsBake && !animated) return;
    if (animated && fullDraft) return;
    if (!animated && quickDraft) return;
    let active = true;
    setBakeError('');
    const timer = setTimeout(
      () => {
        pending.current = pending.current
          .then(async () => {
            if (!active) return;
            if (animated) {
              const result = await bake(recipe, { staticOnly: false });
              if (active) setBaked({ ...result, recipe });
            } else {
              const result = await bake(recipe, { staticOnly: true });
              if (active) setStaticPreview({ ...result, recipe });
            }
          })
          .catch(() => {
            if (active) setBakeError('Could not make the preview. Choose another part or undo.');
          });
      },
      animated ? 140 : 40
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [recipe, needsBake, animated, fullDraft, quickDraft]);

  // Draw static still directly onto canvas (zero animation loop) OR mount animated player when user enables Animate.
  useEffect(() => {
    if (!canvas.current) return;
    const target = canvas.current;
    const abort = new AbortController();
    const urls = [];

    if (!animated) {
      const srcBlob = needsBake ? quickDraft?.still || fullDraft?.still : null;
      const imgUrl = srcBlob
        ? URL.createObjectURL(srcBlob)
        : saved?.assets?.still
          ? resolveAsset('still', saved.assets.still)
          : null;
      if (srcBlob && imgUrl) urls.push(imgUrl);
      if (!imgUrl) return () => urls.forEach((u) => URL.revokeObjectURL(u));
      const img = new Image();
      img.onload = () => {
        if (abort.signal.aborted) return;
        const ctx = target.getContext('2d');
        ctx.clearRect(0, 0, target.width, target.height);
        ctx.drawImage(img, 0, 0, target.width, target.height);
      };
      img.onerror = () => {
        if (!abort.signal.aborted) setPreviewError('Could not show the preview.');
      };
      setPreviewError('');
      img.src = imgUrl;
      return () => {
        abort.abort();
        urls.forEach((u) => URL.revokeObjectURL(u));
      };
    }

    const source = needsBake ? fullDraft : saved;
    if (!source) return undefined;
    const assets = {};
    for (const name of ['sheet', 'room', 'still']) {
      if (source.assets) {
        assets[name] = resolveAsset(name, source.assets[name]);
      } else {
        assets[name] = URL.createObjectURL(source[name]);
        urls.push(assets[name]);
      }
    }
    let player;
    setPreviewError('');
    create(target, { assets, layout: source.layout, recipe: source.recipe, quality: liveQuality, signal: abort.signal })
      .then((p) => {
        if (abort.signal.aborted) {
          p.destroy();
          return;
        }
        player = p;
        player.setState('working');
      })
      .catch(() => {
        if (!abort.signal.aborted) setPreviewError('Could not show the preview.');
      });
    return () => {
      abort.abort();
      player?.destroy();
      urls.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [animated, needsBake, quickDraft, fullDraft, saved, liveQuality, agent.id]);

  // Render real 3D WebGL thumbnails lazily for only the currently visible category/subcategory items.
  useEffect(() => {
    if (!recipe) return undefined;
    const parts = groups.find(([g]) => g === activeGroup)?.[1] ?? [];
    const abort = new AbortController();
    const timer = setTimeout(() => {
      pending.current = pending.current
        .then(async () => {
          if (abort.signal.aborted) return;
          const { renderPartThumbnails } = await import('./maker.js');
          for (const [partKey] of parts) {
            if (abort.signal.aborted) return;
            if (partKey === 'skin' || partKey === 'pal') continue;
            const subKey = partKey.startsWith('d') ? 'desk' : partKey;
            const subs = SUBCATS[subKey];
            const activeSub = subFilters[partKey] ?? 'All';
            const matchFn = subs?.find(([name]) => name === activeSub)?.[1] ?? (() => true);
            const missing = PRESETS[partKey].filter((v) => {
              if (!matchFn(v)) return false;
              return !thumbCache.has(thumbCacheKey(partKey, v, recipe));
            });
            if (!missing.length) continue;
            await renderPartThumbnails(recipe, partKey, missing, {
              size: 112,
              signal: abort.signal,
              onThumb: (val, url) => {
                thumbCache.set(thumbCacheKey(partKey, val, recipe), url);
                if (!abort.signal.aborted) setThumbTick((n) => n + 1);
              },
            });
          }
        })
        .catch(() => {
          /* fallback vector/swatch thumbnails already displayed */
        });
    }, 60);
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [activeGroup, subFilters, recipe?.base, recipe?.pal, recipe?.skin, recipe?.hair]);

  const change = (next) => {
    setHistory([...history, recipe]);
    setRecipe(next);
    setStatus('');
  };
  const undo = () => {
    setRecipe(history.at(-1));
    setHistory(history.slice(0, -1));
    setStatus('');
  };
  const act = async (action) => {
    setBusy(true);
    setStatus(action === 'save' ? 'Saving…' : '');
    try {
      let result;
      if (action === 'save') {
        let ready = fullDraft;
        if (!ready) {
          const res = await bake(recipe, { staticOnly: false });
          ready = { ...res, recipe };
          setBaked(ready);
        }
        const { layout, sheet, room, still } = ready;
        result = await api(path, {
          method: 'PUT',
          body: { recipe, layout, sheet: await encode(sheet), room: await encode(room), still: await encode(still) },
        });
      } else if (action === 'remove') {
        result = await api(path, { method: 'DELETE' });
      } else if (!apiBase) {
        result = await api(`api/agents/${encodeURIComponent(agent.id)}`, {
          method: 'PATCH',
          body: { avatar: `character:${saved.assets.still}` },
        });
      } else {
        result = { ok: true, json: { data: saved } };
      }
      if (!result.ok) throw new Error(errorText(result, 'Could not update the 3D avatar.'));
      if (action !== 'select') {
        const next = result.json.data ?? null;
        setSaved(next);
        setRecipe(next?.recipe ?? recipeForId(agent.id));
        setBaked(null);
        setStaticPreview(null);
        setHistory([]);
      }
      setStatus({ save: 'Saved.', remove: 'Removed.', select: 'Profile picture updated.' }[action]);
      onSaved();
    } catch (err) {
      setStatus(err.message || 'Could not update the 3D avatar.');
    } finally {
      setBusy(false);
    }
  };

  if (loadError) return html`<p class="error" role="alert">${loadError}</p>`;
  if (!recipe) return html`<p class="hint" role="status">Loading 3D avatar…</p>`;

  const currentParts = groups.find(([g]) => g === activeGroup)?.[1] ?? groups[0][1];
  const bakingNow = animated ? needsBake && !fullDraft : needsBake && !quickDraft;

  return html`<div class="pg-detail pg-character">
    <aside class="pg-detail-side pg-box" aria-label="3D avatar preview">
      <h2>Preview</h2>
      <canvas
        class="pg-character-preview"
        ref=${canvas}
        width=${SIZE}
        height=${SIZE}
        role="img"
        aria-label=${`${agent.name}'s 3D avatar`}
      ></canvas>
      <button
        type="button"
        class="btn small pg-character-live"
        aria-pressed=${animated}
        disabled=${busy}
        onClick=${() => setAnimated(!animated)}
      >
        ${animated ? 'Stop live preview' : 'Live preview'}
      </button>
      <p class="meta" role="status">
        ${status ||
        (bakingNow && !bakeError ? (animated ? 'Getting the live preview ready…' : 'Updating preview…') : '')}
      </p>
      ${(bakeError || previewError) && html`<p class="error" role="alert">${bakeError || previewError}</p>`}
      <div class="pg-actions pg-character-actions">
        <button type="button" class="btn" disabled=${busy} onClick=${() => change(randomRecipe(recipe.base))}>
          Random
        </button>
        <button type="button" class="btn" disabled=${busy || !history.length} onClick=${undo}>Undo</button>
        <button type="button" class="btn primary" disabled=${busy || !needsBake} onClick=${() => act('save')}>
          Save
        </button>
        ${saved &&
        agent.avatar !== `character:${saved.assets.still}` &&
        html`<button type="button" class="btn" disabled=${busy} onClick=${() => act('select')}>
          Use as profile picture
        </button>`}
        ${saved &&
        html`<button
          type="button"
          class="btn"
          disabled=${busy}
          onClick=${async () => (await uiConfirm('Remove this 3D avatar?')) && act('remove')}
        >
          Remove
        </button>`}
      </div>
    </aside>
    <div class="pg-tab-body pg-character-parts">
      <div class="av-tabs" role="tablist" aria-label="Avatar part categories">
        ${groups.map(
          ([group]) =>
            html`<button
              key=${group}
              type="button"
              role="tab"
              aria-selected=${activeGroup === group}
              class=${'av-tab' + (activeGroup === group ? ' on' : '')}
              onClick=${() => setActiveGroup(group)}
            >
              ${group}
            </button>`
        )}
      </div>
      <fieldset class="bare" disabled=${busy}>
        <div class="pg-character-fields">
          ${currentParts.map(([key, label]) => {
            const subKey = key.startsWith('d') ? 'desk' : key;
            const subs = SUBCATS[subKey];
            const activeSub = subFilters[key] ?? 'All';
            const matchFn = subs?.find(([name]) => name === activeSub)?.[1] ?? (() => true);
            return html`<div key=${key} class="pg-character-part">
              <span class="pg-character-label" id=${`cp-${key}`}>${label}</span>
              ${subs &&
              html`<div class="av-subtabs" role="toolbar" aria-label=${`${label} subcategories`}>
                ${subs.map(
                  ([subName]) =>
                    html`<button
                      key=${subName}
                      type="button"
                      class=${'av-subtab' + (activeSub === subName ? ' on' : '')}
                      aria-pressed=${activeSub === subName}
                      onClick=${() => setSubFilters((s) => ({ ...s, [key]: subName }))}
                    >
                      ${subName}
                    </button>`
                )}
              </div>`}
              <div class="av-grid" role="radiogroup" aria-labelledby=${`cp-${key}`}>
                ${PRESETS[key].map((value, i) => {
                  if (
                    key.startsWith('d') &&
                    ['d1', 'd2', 'd3'].some((slot) => slot !== key && recipe[slot] === value)
                  ) {
                    return null;
                  }
                  if (!matchFn(value)) return null;
                  const itemLabel = labels[key][i];
                  const selected = recipe[key] === value;
                  const realUrl = thumbTick >= 0 ? thumbCache.get(thumbCacheKey(key, value, recipe)) : null;
                  return html`<button
                    key=${value}
                    type="button"
                    role="radio"
                    aria-checked=${selected}
                    title=${itemLabel}
                    class=${'av-item' + (selected ? ' on' : '')}
                    onClick=${() => !selected && change({ ...recipe, [key]: value })}
                  >
                    <${ItemThumb} partKey=${key} value=${value} recipe=${recipe} realUrl=${realUrl} />
                    <span class="av-item-name">${itemLabel}</span>
                  </button>`;
                })}
              </div>
            </div>`;
          })}
        </div>
      </fieldset>
    </div>
  </div>`;
}
