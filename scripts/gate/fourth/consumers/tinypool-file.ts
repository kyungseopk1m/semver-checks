import type { Options } from 'tinypool';
export const file = (o: Options): string => o.filename ?? '';
