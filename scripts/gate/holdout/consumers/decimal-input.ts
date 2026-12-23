import { Decimal } from 'decimal.js';
export const normalize = (v: Decimal.Value): number =>
  typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : v.toNumber();
