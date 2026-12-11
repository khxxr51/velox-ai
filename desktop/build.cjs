const { packager } = require('@electron/packager');

packager({
  dir: '.',
  name: 'Velox-AI',
  platform: 'win32',
  arch: 'x64',
  out: 'desktop-dist',
  overwrite: true,
  ignore: [/^\/src/, /^\/android/, /^\/node_modules\/@capacitor/, /^\/\.git/]
}).then(() => console.log('Build done')).catch((err) => { console.error(err); process.exit(1); });
