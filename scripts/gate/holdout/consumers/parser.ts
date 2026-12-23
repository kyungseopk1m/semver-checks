import { parse, parseExpression } from '@babel/parser';
const file = parse('const id: number = 42', { sourceType: 'module', plugins: ['typescript'] });
export const tags: string[] = file.program.body.map(node => node.type);
export const expr = parseExpression('1 + 2');
