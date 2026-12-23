import { parseSync, transformSync, type Options } from '@swc/core';
const options: Options = { jsc: { parser: { syntax: 'typescript' }, target: 'es2022' }, sourceMaps: true };
const program = parseSync('const a = 1', { syntax: 'typescript' });
export const source: string = transformSync(program, options).code;
