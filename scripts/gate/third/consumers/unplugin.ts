import { createUnplugin } from 'unplugin';
export const adapter = createUnplugin<{ prefix: string }>(options => ({
  name: 'prefix', transform(code, id) {
    if (id.endsWith('.js')) return { code: options.prefix + code, map: null };
  },
}));
