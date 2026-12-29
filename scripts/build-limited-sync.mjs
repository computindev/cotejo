import { build } from 'esbuild';
import { copyFileSync, rmSync, writeFileSync } from 'node:fs';

// A separate graph, not the self-hosted output with selected files deleted.
const outdir = 'dist/limited-sync';
rmSync(outdir, { recursive: true, force: true });
const { metafile } = await build({
  entryPoints: ['apps/server/limited/server.ts', 'apps/server/limited/preflight.ts'],
  outdir,
  outExtension: { '.js': '.cjs' },
  bundle: true,
  platform: 'node',
  target: 'node22',
  metafile: true,
  // Pin pg to its bundled JS driver; never resolve optional native modules from the host.
  plugins: [{
    name: 'no-native-driver',
    setup(builder) {
      builder.onResolve({ filter: /^pg-native$/ }, () => ({ path: 'pg-native', namespace: 'disabled' }));
      builder.onLoad({ filter: /.*/, namespace: 'disabled' }, () => ({ contents: `throw new Error('Unsupported driver')` }));
    },
  }],
});
copyFileSync('apps/web/limited/index.html', `${outdir}/index.html`);
writeFileSync('dist/limited-inputs.json', JSON.stringify(metafile));
