import { build } from 'esbuild';
import { copyFile } from 'node:fs/promises';

await build({
  entryPoints: ['archive.js'],
  bundle: true,
  minify: true,
  target: 'chrome116',
  // 将完整的本地依赖封装成自包含函数，Worker 复用同一份代码，不请求外部脚本。
  banner: { js: '/*! Mediabunny 1.66.8, MPL-2.0. Source: https://www.npmjs.com/package/mediabunny/v/1.66.8 — see Mediabunny-LICENSE.txt. Build: encoder/build.mjs */\n(function loadArchive(){' },
  footer: { js: '})();' },
  outfile: '../BiliRewind/archive.js'
});
await copyFile('node_modules/mediabunny/LICENSE', '../BiliRewind/Mediabunny-LICENSE.txt');
