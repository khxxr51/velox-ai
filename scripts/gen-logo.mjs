// Logo regeneration: builds every icon size from the approved source logo.
// The current Desktop/velox-logo.png is ALREADY a transparent PNG (alpha
// channel present, no black background), so it is used directly as the
// transparent master — no black-removal keying is applied.
// Run from repo root: node scripts/gen-logo.mjs

import sharp from 'sharp';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = 'C:/Users/copar/Desktop/velox-logo.png';
const BG = '#050505'; // splash/background fill behind the transparent mark

const srcMeta = await sharp(SRC).metadata();
console.log('source:', srcMeta.width + 'x' + srcMeta.height, srcMeta.format, 'alpha=' + srcMeta.hasAlpha, 'ch=' + srcMeta.channels);
if (!srcMeta.hasAlpha) {
  throw new Error('Source logo has no alpha channel — expected a pre-cut transparent PNG. Aborting instead of keying.');
}
// Direct copy: the pre-cut transparent master, untouched.
const transparentBuf = fs.readFileSync(SRC);
fs.writeFileSync(path.join(root, 'assets/velox-logo-transparent.png'), transparentBuf);
console.log('wrote assets/velox-logo-transparent.png', transparentBuf.length);

const srcT = () => sharp(transparentBuf);
const resizedT = (w, h) => srcT().resize(w, h, { fit: 'cover' });
const onBg = (w, h, logo) =>
  sharp({ create: { width: w, height: h, channels: 4, background: BG } })
    .composite([{ input: logo, gravity: 'center' }]);

async function write(buf, rel) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, buf);
  console.log('wrote', rel, buf.length);
}
const png = async (pipeline) => pipeline.png().toBuffer();

// ---- 1) Android launcher icons (each density: legacy + adaptive fg) ----
// Legacy ic_launcher/round = full-bleed transparent mark. Adaptive foreground
// = mark inside the 66% safe zone on a TRANSPARENT canvas (no dark fill);
// mipmap-anydpi-v26 pairs it with @android:color/transparent background so
// launchers (incl. XOS) never wrap it in a black backdrop and Play targetSdk
// rules stay satisfied.
const densities = { ldpi: 36, mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 };
for (const [density, size] of Object.entries(densities)) {
  const dir = `android/app/src/main/res/mipmap-${density}`;
  const full = await png(resizedT(size, size));
  await write(full, `${dir}/ic_launcher.png`);
  await write(full, `${dir}/ic_launcher_round.png`);
  const fgSize = Math.round(size * 2.25);
  const logoInFg = Math.round(fgSize * 0.66);
  const fgLogo = await resizedT(logoInFg, logoInFg).png().toBuffer();
  const fg = await png(
    sharp({ create: { width: fgSize, height: fgSize, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: fgLogo, gravity: 'center' }]),
  );
  await write(fg, `${dir}/ic_launcher_foreground.png`);
}

// ---- 2) Android splash screens (26 variants, keep native dims) ----
const drawableDirs = fs.readdirSync(path.join(root, 'android/app/src/main/res'))
  .filter((d) => d.startsWith('drawable'));
for (const d of drawableDirs) {
  const rel = `android/app/src/main/res/${d}/splash.png`;
  const abs = path.join(root, rel);
  if (!fs.existsSync(abs)) continue;
  const m = await sharp(abs).metadata();
  const logoSide = Math.round(Math.min(m.width, m.height) * 0.7);
  const logo = await resizedT(logoSide, logoSide).png().toBuffer();
  const buf = await png(onBg(m.width, m.height, logo));
  await write(buf, rel);
}

// ---- 3) Web / PWA icons (transparent) + favicon ----
await write(await png(resizedT(180, 180)), 'public/icons/icon-180.png');
await write(await png(resizedT(192, 192)), 'public/icons/icon-192.png');
await write(await png(resizedT(512, 512)), 'public/icons/icon-512.png');
await write(transparentBuf, 'assets/icon.png');
await write(await png(onBg(2732, 2732, await resizedT(1912, 1912).png().toBuffer())), 'assets/splash.png');
await write(await png(resizedT(192, 192)), 'desktop/splash-icon.png');

// Multi-size favicon.ico (16..256) — ICO container with PNG members.
async function buildIco(sizes) {
  const images = [];
  for (const s of sizes) {
    const data = await png(resizedT(s, s));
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
