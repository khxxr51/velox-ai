// Replaces the icon group inside an existing electron-packager exe using the
// same resedit library electron-packager ships — no re-download, no repackaging.
// Usage: node scripts/set-exe-icon.mjs <exePath> <iconIcoPath>
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const exePath = process.argv[2];
const iconPath = process.argv[3];
if (!exePath || !iconPath) {
  console.error('usage: node scripts/set-exe-icon.mjs <exe> <icon.ico>');
  process.exit(1);
}

// resedit is a dependency of @electron/packager; resolve through it so the
// exact version electron-packager uses performs the replacement.
const packagerDir = path.dirname(require.resolve('@electron/packager/package.json'));
const { load } = require(require.resolve('resedit/cjs', { paths: [packagerDir] }));

const resedit = await load();
const exeData = fs.readFileSync(exePath);
const exe = resedit.NtExecutable.from(exeData);
const res = resedit.NtExecutableResource.from(exe);
const groups = resedit.Resource.IconGroupEntry.fromEntries(res.entries);
if (groups.length === 0) {
  console.error('no icon group found in exe');
  process.exit(1);
}
const iconFile = resedit.Data.IconFile.from(fs.readFileSync(iconPath));
resedit.Resource.IconGroupEntry.replaceIconsForResource(
  res.entries, groups[0].id, groups[0].lang,
  iconFile.icons.map((item) => item.data),
);
res.outputResource(exe);
fs.writeFileSync(exePath, Buffer.from(exe.generate()));
console.log('icon replaced in', exePath, 'from', iconPath);
