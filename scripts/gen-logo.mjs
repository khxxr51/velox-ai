// Logo regeneration: builds every icon size from the approved source logo.
// The Desktop/velox-logo.png source is a tall crystal star nearly touching the
// top/bottom edges of its square canvas. Every output below therefore uses
// `fit: 'contain'` with a built-in safety margin (14% web/ICO/legacy,
// 18% adaptive foreground) so the star never touches the square edge, and the
// adaptive background is the explicit luxury charcoal #050811.
// Run from repo root: node scripts/gen-logo.mjs

import sharp from 'sharp';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = 'C:/Users/copar/Desktop/velox-logo.png';
const BG = '#060A16'; // luxury navy gradient background
const PAD = 0.18; // safety margin around the star (web / ICO / legacy / splash)
const FG_PAD = 0.18; // extra margin for adaptive foreground (launcher masks)

const srcMeta = await sharp(SRC).metadata();
console.log('source:', srcMeta.width + 'x' + srcMeta.height, srcMeta.format, 'alpha=' + srcMeta.hasAlpha, 'ch=' + srcMeta.channels);
if (!srcMeta.hasAlpha) {
  throw new Error('Source logo has no alpha channel — expected a pre-cut transparent PNG. Aborting instead of keying.');
}
const transparentBuf = fs.readFileSync(SRC);
fs.writeFileSync(path.join(root, 'assets/velox-logo-transparent.png'), transparentBuf);
console.log('wrote assets/velox-logo-transparent.png', transparentBuf.length);

const srcT = () => sharp(transparentBuf);
// Contain with margin: the logo box is (1 - 2*pad) of the canvas, centered, so
// transparent air always separates the star from every square edge.
const contained = async (canvasSize, pad = PAD) => {
  const box = Math.max(1, Math.round(canvasSize * (1 - 2 * pad)));
  const logo = await srcT()
    .resize(box, box, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer();
  return sharp({
    create: { width: canvasSize, height: canvasSize, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  }).composite([{ input: logo, gravity: 'center' }]);
};
const onBgContained = async (w, h, pad = PAD) => {
  const side = Math.round(Math.min(w, h) * (1 - 2 * pad));
  const logo = await srcT()
    .resize(side, side, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer();
  // Navy night gradient: #060A16 to #111B36 with soft blue center halo
  const gradientBuf = await sharp({
    create: {
      width: w,
      height: h,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([
      {
        input: await sharp({
          create: { width: w, height: h, channels: 4, background: '#060A16' },
        }).png().toBuffer(),
        blend: 'over',
      },
      {
        input: await sharp({
          create: { width: w, height: h, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
        })
          .composite([
            {
              input: Buffer.from(
                `<svg width="${w}" height="${h}"><defs><radialGradient id="halo" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="#1E3A8A" stop-opacity="0.35"/><stop offset="70%" stop-color="#060A16" stop-opacity="0"/></radialGradient></defs><rect width="100%" height="100%" fill="url(#halo)"/></svg>`
              ),
            },
          ])
          .png()
          .toBuffer(),
        blend: 'over',
      },
    ])
    .png()
    .toBuffer();
  return sharp({ create: { width: w, height: h, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).composite([
    { input: gradientBuf, gravity: 'center' },
    { input: logo, gravity: 'center' },
  ]);
};

async function write(buf, rel) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, buf);
  console.log('wrote', rel, buf.length);
}
const png = async (pipeline) => pipeline.png().toBuffer();

// ---- 1) Android launcher icons (each density: legacy + adaptive fg) ----
const densities = { ldpi: 36, mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 };
for (const [density, size] of Object.entries(densities)) {
  const dir = `android/app/src/main/res/mipmap-${density}`;
  const full = await png(await contained(size));
  await write(full, `${dir}/ic_launcher.png`);
  await write(full, `${dir}/ic_launcher_round.png`);
  const fgSize = Math.round(size * 2.25);
  const fg = await png(await contained(fgSize, FG_PAD));
  await write(fg, `${dir}/ic_launcher_foreground.png`);
}
// Explicit adaptive background layer (#050811) paired in ic_launcher.xml.
for (const [density, size] of Object.entries(densities)) {
  const fgSize = Math.round(size * 2.25);
  const bg = await png(
    sharp({ create: { width: fgSize, height: fgSize, channels: 4, background: BG } }),
  );
  await write(bg, `android/app/src/main/res/mipmap-${density}/ic_launcher_background.png`);
}

// ---- 2) Android splash screens (26 variants, keep native dims) ----
const drawableDirs = fs.readdirSync(path.join(root, 'android/app/src/main/res'))
  .filter((d) => d.startsWith('drawable'));
for (const d of drawableDirs) {
  const rel = `android/app/src/main/res/${d}/splash.png`;
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs)) continue;
  const m = await sharp(abs).metadata();
  const buf = await png(await onBgContained(m.width, m.height));
  await write(buf, rel);
}

// ---- 3) Web / PWA icons (transparent, contained) + favicon ----
await write(await png(await contained(180)), 'public/icons/icon-180.png');
await write(await png(await contained(192)), 'public/icons/icon-192.png');
await write(await png(await contained(512)), 'public/icons/icon-512.png');
// Public master logo (transparent) for in-app use.
await write(transparentBuf, 'public/velox-logo.png');
await write(transparentBuf, 'assets/icon.png');
await write(await png(await onBgContained(2732, 2732)), 'assets/splash.png');
await write(await png(await contained(192)), 'desktop/splash-icon.png');

// Multi-size favicon.ico (16..256) — ICO container with PNG members.
async function buildIco(sizes) {
  const images = [];
  for (const s of sizes) {
    const data = await png(await contained(s));
    images.push({ size: s, data });
  }
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = 6 + images.length * 16;
  const entries = [];
  for (const img of images) {
    const e = Buffer.alloc(16);
    e[0] = img.size >= 256 ? 0 : img.size;
    e[1] = img.size >= 256 ? 0 : img.size;
    e[2] = 0; e[3] = 0;
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(img.data.length, 8);
    e.writeUInt32LE(offset, 12);
    entries.push(e);
    offset += img.data.length;
  }
  return Buffer.concat([header, ...entries, ...images.map((i) => i.data)]);
}
const ico = await buildIco([16, 20, 24, 28, 32, 40, 48, 64, 128, 256]);
await write(ico, 'public/favicon.ico');
await write(ico, 'desktop/icon.ico');
await write(ico, 'favicon.ico');

// Android bundled web assets (offline WebView copies must match public/).
for (const rel of ['icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png', 'favicon.ico']) {
  const from = path.join(root, 'public', rel);
  const to = path.join(root, 'android/app/src/main/assets/public', rel);
  if (fs.existsSync(from)) {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    console.log('copied android asset', rel);
  }
}
console.log('DONE');
