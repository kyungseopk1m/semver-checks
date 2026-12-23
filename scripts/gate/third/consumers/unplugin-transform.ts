import type { UnpluginOptions } from 'unplugin';
export const plugin: UnpluginOptions = { name: 'test', transform: { filter: { id: /js/ }, handler: code => code } };
