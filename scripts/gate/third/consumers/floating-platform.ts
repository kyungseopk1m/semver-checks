import type { Platform } from '@floating-ui/dom';
declare const adapter: Omit<Platform, 'getScale' | 'isRTL'>;
export const platform: Platform = adapter;
