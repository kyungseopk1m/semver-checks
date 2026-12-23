import { purry } from 'remeda';
export const double = (n: number) => purry((x: number) => x * 2, 1, [n]);
