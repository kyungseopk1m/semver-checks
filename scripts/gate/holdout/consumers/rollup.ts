import { rollup, type Plugin } from 'rollup';
const plugin: Plugin = { name: 'virtual', resolveId(id) { return id === 'main' ? id : null; } };
export const bundle = rollup({ input: 'main', plugins: [plugin] })
  .then(build => build.generate({ format: 'es' }));
