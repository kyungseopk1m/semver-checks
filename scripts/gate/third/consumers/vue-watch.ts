import type { WatchOptions } from 'vue';
export const deep = (opts: WatchOptions): boolean => opts.deep ?? false;
