import { parse } from 'acorn';
export const tree = parse('let x = 1', { ecmaVersion: 2022 });
