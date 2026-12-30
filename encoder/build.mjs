import { build } from 'esbuild';
import { copyFile } from 'node:fs/promises';

await build({
  entryPoints: ['archive.js'],
  bundle: true,
  minify: true,
  target: 'chrome116',
  banner: { js: '/*! Mediabunny 1.66.8, MPL-2.0. Source: https://www.npmjs.com/package/mediabunny/v/1.66.8 — see Mediabunny-LICENSE.txt. Build: encoder/build.mjs */' },
  outfile: '../BiliRewind/archive.js'
});
await copyFile('node_modules/mediabunny/LICENSE', '../BiliRewind/Mediabunny-LICENSE.txt');
