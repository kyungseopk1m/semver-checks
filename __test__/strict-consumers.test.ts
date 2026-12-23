import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { diff, extract } from '../src/index.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function snapshot(source: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'callback-'));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: { strict: true, target: 'ES2022', skipLibCheck: true },
  }));
  fs.writeFileSync(path.join(dir, 'index.d.ts'), source);
  return extract({ projectPath: dir });
}

async function changes(before: string, after: string) {
  return diff(await snapshot('export {};\n' + before), await snapshot('export {};\n' + after)).changes;
}

const options = (value: string) => `
  interface Context<T> { value: T }
  export interface Options<T> { delay?: ${value} }
`;
const printer = (args: string) => `
  export declare class Path<T = any> { node: T }
  declare namespace builder { type Doc = string | Doc[] }
  export type Doc = builder.Doc;
  export interface Printer<T = any> { render(print: (${args}) => Doc): void }
`;
const record = (member: string) => `
  export declare const Codes: { readonly START: 'START'; ${member} };
`;

it('proves a primitive option can now return a function even with a private context', async () => {
  expect(await changes(options('number'), options('number | ((ctx: Context<T>) => number)')))
    .toContainEqual(expect.objectContaining({
      symbolPath: 'Options.delay', kind: 'property-type-changed', confidence: 'proven',
    }));
});

it('does not treat a callback inside an object as a callable option', async () => {
  const result = await changes(options('number'), options('number | { read: (ctx: Context<T>) => number }'));
  expect(result.some(c => c.confidence === 'proven')).toBe(false);
});

it('proves a callback may now be invoked without its formerly required argument', async () => {
  const result = await changes(printer('path: Path<T>'), printer('selector?: string | number | Array<string | number> | Path<T>, args?: unknown'));
  expect(result).toContainEqual(expect.objectContaining({
    symbolPath: 'Printer.render.print', kind: 'param-type-changed', confidence: 'proven',
  }));
});

it('keeps unchanged callback minimum arity and ambiguous rest tuples out of strict', async () => {
  for (const args of ['path: Path<T>, args?: unknown', '...args: [path: Path<T>]']) {
    const result = await changes(printer('path: Path<T>'), printer(args));
    expect(result.some(c => c.confidence === 'proven')).toBe(false);
  }
});

it('proves new keys on readonly string constants used by exhaustive mappings', async () => {
  expect(await changes(record(''), record("readonly END: 'END'"))).toContainEqual(expect.objectContaining({
    symbolPath: 'Codes', kind: 'variable-type-changed', confidence: 'proven',
  }));
});

it('does not promote general objects or writable records to exhaustive constants', async () => {
  for (const member of ["readonly label: 'other'", "END: 'END'", 'readonly count: number']) {
    const result = await changes(record(''), record(member));
    expect(result.some(c => c.confidence === 'proven')).toBe(false);
  }
});

const loader = (type: string) => `export declare function load(source: ${type}): void;`;

it.each(['node:buffer', 'buffer'])('tracks a Buffer import from %s when reading Parameters', async module => {
  const result = await changes(loader('string'),
    `import type { Buffer as Bytes } from '${module}';` + loader('Bytes | string'));
  expect(result).toContainEqual(expect.objectContaining({
    symbolPath: 'load.source', kind: 'param-type-changed', confidence: 'proven',
  }));
});

it.each([
  'type Buffer = string;',
  "import type { Buffer } from 'unresolved-lib';",
  "import type { Other as Buffer } from 'node:buffer';",
])('does not infer a binary type from the name alone (%s)', async prefix => {
  const result = await changes(loader('string'), prefix + loader('string | Buffer'));
  expect(result.some(c => c.confidence === 'proven')).toBe(false);
});
