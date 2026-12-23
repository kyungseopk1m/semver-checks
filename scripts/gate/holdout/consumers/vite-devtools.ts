import type { ResolvedConfig } from 'vite';
export const enabled = (config: ResolvedConfig): boolean => config.devtools.enabled;
