const { packager } = require('@electron/packager');
const fs = require('fs');
const path = require('path');

const distDir = path.join(__dirname, '..', 'dist');
if (!fs.existsSync(path.join(distDir, 'index.html'))) {
  console.error('dist/index.html is missing. Run "npm run build" first so the desktop shell bundles the local UI.');
  process.exit(1);
}

packager({
  dir: '.',
  name: 'Velox-AI',
  platform: 'win32',
  arch: 'x64',
  out: 'desktop-dist',
  overwrite: true,
  prune: false,
  icon: path.join(__dirname, 'icon.ico'),
  ignore: [
    /^\/src(?:\/|$)/,
    /^\/android(?:\/|$)/,
    /^\/node_modules(?:\/|$)/,
    /^\/\.git(?:\/|$)/,
    /^\/desktop-dist(?:\/|$)/,
    /^\/electron-dist-extracted(?:\/|$)/,
    /^\/backups(?:\/|$)/,
    /^\/dist(?:\/|$)/,
    /^\/docs(?:\/|$)/,
    /^\/2026-12-(?:.*)(?:\/|$)/,
    /^\/1e5e8945(?:\/|$)/,
    /^\/scripts(?:\/|$)/,
    /^\/api(?:\/|$)/,
    /^\/supabase(?:\/|$)/,
    /^\/.env(?:\/|$)/,
    /\.env(?:\.local|\.development|\.production)?$/,
  ]
}).then(() => console.log('Build done')).catch((err) => { console.error(err); process.exit(1); });
