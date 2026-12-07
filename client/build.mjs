// Bundles the browser clients, which the relay serves:
//   client/src    -> client/dist/annotate.js   at /client/v1/annotate.js         (deck review)
//   client/portal -> client/dist/portal.js     at /client/portal/v1/portal.js    (project portals)
// Yjs, y-protocols, Preact, marked, and DOMPurify are bundled in. Run: node client/build.mjs [--watch]
import * as esbuild from 'esbuild';
const common = { bundle: true, format: 'iife', target: ['chrome110', 'safari16', 'firefox115'], minify: true, sourcemap: true, legalComments: 'eof', logLevel: 'info' };
const builds = [
  {
    ...common,
    entryPoints: [new URL('./src/index.js', import.meta.url).pathname],
    outfile: new URL('./dist/annotate.js', import.meta.url).pathname,
    banner: { js: '/* Deck review client (deck-relay/client). Built bundle: edit client/src and run node client/build.mjs. */' },
  },
  {
    ...common,
    entryPoints: [new URL('./portal/index.jsx', import.meta.url).pathname],
    outfile: new URL('./dist/portal.js', import.meta.url).pathname,
    jsx: 'automatic', jsxImportSource: 'preact', loader: { '.css': 'text' },
    banner: { js: '/* Project portal (deck-relay/client/portal). Built bundle: edit client/portal and run node client/build.mjs. */' },
  },
];
if (process.argv.includes('--watch')) { for (const b of builds) await (await esbuild.context(b)).watch(); }
else await Promise.all(builds.map((b) => esbuild.build(b)));
