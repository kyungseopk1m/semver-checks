import { Decimal } from 'decimal.js';
const constructor: typeof Decimal = Decimal;
const value: Decimal = new constructor(3);
export const label: string = value.toFixed(1);
