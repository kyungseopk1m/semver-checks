import { Decimal } from 'decimal.js';
export const total = (a: Decimal.Value, b: Decimal.Value): string =>
  new Decimal(a).plus(b).toFixed(2);
