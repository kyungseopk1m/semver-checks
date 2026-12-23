import type { SourceMapOptions } from 'magic-string';
export const mode = (o: SourceMapOptions): boolean | 'boundary' => o.hires ?? false;
