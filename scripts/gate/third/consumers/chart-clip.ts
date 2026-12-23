import type { CoreScaleOptions } from 'chart.js';
declare const existing: Omit<CoreScaleOptions, 'clip'>;
export const scale: CoreScaleOptions = existing;
