import { pipe, map, filter, groupBy } from 'remeda';
const values: number[] = pipe([1, 2, 3], filter(x => x > 1), map(x => x * 2));
export const groups = groupBy(values, n => n % 2 ? 'odd' : 'even');
