import { build, transform, type Plugin } from 'esbuild';
const plugin: Plugin = { name: 'noop', setup(api) { api.onEnd(() => {}); } };
export const bundle = build({ entryPoints: ['index.ts'], write: false, plugins: [plugin] })
  .then(result => result.outputFiles[0].text);
export const js = transform('const n: number = 1', { loader: 'ts' });
