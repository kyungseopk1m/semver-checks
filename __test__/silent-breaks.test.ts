import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Project, ts } from 'ts-morph';
import { compare, diff, extract } from '../src/index.js';
import * as npm from '../src/resolve/npm-resolver.js';
import * as npmCli from '../src/resolve/npm-command.js';

const dirs: string[] = [];
afterEach(() => vi.restoreAllMocks());
afterAll(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

type Files = string | Record<string, string>;
const files = (source: Files): Record<string, string> => (typeof source === 'string' ? { 'index.d.ts': source } : source);

function write(source: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'semver-checks-silent-'));
  dirs.push(dir);
  for (const [name, content] of Object.entries(source)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

function snapshot(source: Files) {
  return extract({
    projectPath: write({
      'tsconfig.json': JSON.stringify({ compilerOptions: {
        strict: true, skipLibCheck: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler',
      } }),
      ...files(source),
    }),
  });
}

async function changes(before: Files, after: Files) {
  return diff(await snapshot(before), await snapshot(after)).changes;
}

// The oracle: does this consumer compile against these declarations?
function compiles(source: Files, consumer: string): boolean {
  const project = new Project({
    useInMemoryFileSystem: true,
    compilerOptions: {
      strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, esModuleInterop: true,
    },
  });
  for (const [name, content] of Object.entries(files(source))) project.createSourceFile(`/pkg/${name}`, content);
  const file = project.createSourceFile('/consumer.ts', consumer);
  return project.getProgram().getSemanticDiagnostics(file).length === 0;
}

interface Break {
  name: string;
  before: Files;
  after: Files;
  consumer: string;
  expected: { kind: string; symbolPath: string };
}

const lib = "import * as lib from './pkg/index.js';";
const breaks: Break[] = [
  {
    name: 'an optional key dropped from a returned object',
    before: 'export declare function f(): { a?: number; b: number };',
    after: 'export declare function f(): { b: number };',
    consumer: `${lib} lib.f().a;`,
    expected: { kind: 'return-type-changed', symbolPath: 'f' },
  },
  {
    name: 'an optional key dropped inside a promise',
    before: 'export declare function f(): Promise<{ a?: number; b: number }>;',
    after: 'export declare function f(): Promise<{ b: number }>;',
    consumer: `${lib} lib.f().then(r => r.a);`,
    expected: { kind: 'return-type-changed', symbolPath: 'f' },
  },
  {
    name: 'an option an object literal can no longer carry',
    before: 'export declare function f(o: { a?: number; b: number }): void;',
    after: 'export declare function f(o: { b: number }): void;',
    consumer: `${lib} lib.f({ a: 1, b: 1 });`,
    expected: { kind: 'param-type-changed', symbolPath: 'f.o' },
  },
  {
    name: 'a key dropped from what a callback receives',
    before: 'export declare function f(cb: (e: { a?: number; b: number }) => void): void;',
    after: 'export declare function f(cb: (e: { b: number }) => void): void;',
    consumer: `${lib} lib.f(e => e.a);`,
    expected: { kind: 'param-type-changed', symbolPath: 'f.cb' },
  },
  {
    name: 'a method that takes fewer argument types',
    before: 'export declare const c: { send(value: string | number): void };',
    after: 'export declare const c: { send(value: string): void };',
    consumer: `${lib} lib.c.send(1);`,
    expected: { kind: 'variable-type-changed', symbolPath: 'c' },
  },
  {
    name: 'a class that became abstract',
    before: 'export declare class C { a(): void }',
    after: 'export declare abstract class C { a(): void }',
    consumer: `${lib} new lib.C();`,
    expected: { kind: 'class-became-abstract', symbolPath: 'C' },
  },
  {
    name: 'an abstract member subclasses do not implement',
    before: 'export declare abstract class C { abstract a(): void }',
    after: 'export declare abstract class C { abstract a(): void; protected abstract b(): void }',
    consumer: `${lib} class D extends lib.C { a() {} }`,
    expected: { kind: 'class-abstract-member-added', symbolPath: 'C.b' },
  },
  {
    name: 'an abstract member inherited from a private base',
    before: 'declare abstract class B {} export declare abstract class C extends B {} export {};',
    after: 'declare abstract class B { abstract b(): void } export declare abstract class C extends B {} export {};',
    consumer: `${lib} class D extends lib.C {}`,
    expected: { kind: 'class-abstract-member-added', symbolPath: 'C.b' },
  },
  {
    name: 'a function assigned with export = and merged with a namespace',
    before: 'declare function f(a: string): void; declare namespace f { const v: string } export = f;',
    after: 'declare function f(a: string, b: number): void; declare namespace f { const v: string } export = f;',
    consumer: "import f from './pkg/index.js'; f('a');",
    expected: { kind: 'required-param-added', symbolPath: 'default' },
  },
  {
    name: 'a member in the second block of a merged interface',
    before: 'export interface I { a: string } export interface I { b: string }',
    after: 'export interface I { a: string } export interface I { }',
    consumer: `${lib} declare const i: lib.I; i.b;`,
    expected: { kind: 'property-removed', symbolPath: 'I.b' },
  },
  {
    name: 'a member an interface merges into a class',
    before: 'export interface C { on(): void } export declare class C { a: string }',
    after: 'export interface C { } export declare class C { a: string }',
    consumer: `${lib} new lib.C().on();`,
    expected: { kind: 'class-method-removed', symbolPath: 'C.on' },
  },
  {
    name: 'a file re-exported as a namespace',
    before: { 'index.d.ts': "export * as utils from './utils.js';", 'utils.d.ts': 'export declare const a: string, b: string;' },
    after: { 'index.d.ts': "export * as utils from './utils.js';", 'utils.d.ts': 'export declare const a: string;' },
    consumer: `${lib} lib.utils.b;`,
    expected: { kind: 'export-removed', symbolPath: 'utils.b' },
  },
  {
    name: 'a property on a callable constant',
    before: 'export declare const f: { (x: string): void; version: string };',
    after: 'export declare const f: { (x: string): void };',
    consumer: `${lib} lib.f.version;`,
    expected: { kind: 'export-removed', symbolPath: 'f.version' },
  },
  {
    name: 'the value half of a name that is also a type',
    before: 'export interface F { a: string } export declare const F: { make(): F };',
    after: 'export interface F { a: string } export declare const F: { build(): F };',
    consumer: `${lib} lib.F.make();`,
    expected: { kind: 'variable-type-changed', symbolPath: 'typeof F' },
  },
  {
    name: 'the type half of a name whose value is written first',
    before: "export declare const F: { a: string }; export type F = 'a' | 'b';",
    after: "export declare const F: { a: string }; export type F = 'a';",
    consumer: `${lib} const v: lib.F = 'b';`,
    expected: { kind: 'type-alias-changed', symbolPath: 'F' },
  },
];

describe('breaks that used to read as patch', () => {
  it.each(breaks)('proves $name', async ({ before, after, consumer, expected }) => {
    expect([compiles(before, consumer), compiles(after, consumer)]).toEqual([true, false]);
    expect(await changes(before, after)).toContainEqual(expect.objectContaining({ ...expected, severity: 'major', confidence: 'proven' }));
  });

  it('keeps a lost write and a lost protected member at review level', async () => {
    expect(await changes('export declare const c: { a: string };', 'export declare const c: { readonly a: string };'))
      .toEqual([expect.objectContaining({ kind: 'variable-type-changed', severity: 'major', confidence: 'heuristic' })]);
    expect(await changes(
      'export declare class C { protected p: string; private x: string }',
      'export declare class C { private x: string }',
    )).toEqual([expect.objectContaining({ kind: 'class-property-removed', symbolPath: 'C.p', confidence: 'heuristic' })]);
  });
});

describe('changes no consumer can notice', () => {
  const same: Array<[string, Files, Files]> = [
    ['an optional key added to an option bag', 'export declare function f(o: { a?: number }): void;', 'export declare function f(o: { a?: number; b?: number }): void;'],
    ['a key covered by an index signature', 'export declare const c: { a?: string; [k: string]: string | undefined };', 'export declare const c: { [k: string]: string | undefined };'],
    ['readonly on what a returned function takes', 'export declare function f(): (o: { a: string }) => void;', 'export declare function f(): (o: { readonly a: string }) => void;'],
    ['a type added next to a value of the same name', 'export declare const F: { a: string };', 'export declare const F: { a: string }; export type F = string;'],
    ['readonly on a parameter', 'export declare function f(o: { a: string }): void;', 'export declare function f(o: { readonly a: string }): void;'],
    ['a key another union member still accepts', 'export declare function f(o: { a?: number; b: number } | { c: string }): void;', 'export declare function f(o: { b: number; a?: number } | { c: string }): void;'],
    ['interface blocks joined into one', 'export interface I { a: string } export interface I { b(): void }', 'export interface I { a: string; b(): void }'],
    ['a type and a value declared in the other order', 'export type F = string; export declare const F: { a: string };', 'export declare const F: { a: string }; export type F = string;'],
    ['a protected member moved to a base', 'export declare class C { protected p: string }', 'export declare class B { protected p: string } export declare class C extends B {}'],
    ['an implemented abstract member', 'export declare abstract class C { abstract a(): void }', 'export declare abstract class C { a(): void }'],
  ];
  it.each(same)('reports no break for %s', async (_name, before, after) => {
    expect((await changes(before, after)).filter((c) => c.severity === 'major' && !c.kind.startsWith('class-heritage'))).toEqual([]);
  });
});

describe('one declaration under several names', () => {
  it('does not prove a removal when a type and a value become one class', async () => {
    const result = await changes(
      'export interface F { a: string } export declare const F: { new (): F };',
      'export declare class F { a: string }',
    );
    expect(result.filter((c) => c.confidence === 'proven')).toEqual([]);
  });

  it('reports a change once when several subpaths serve it', async () => {
    const release = (api: string) => ({
      'package.json': JSON.stringify({ name: 'pkg', exports: {
        '.': { types: './index.d.ts' }, './index': { types: './index.d.ts' }, './api': { types: './api.d.ts' },
      } }),
      'index.d.ts': "export * from './api.js'; export declare const own: string;",
      'api.d.ts': api,
    });
    const result = await changes(
      release('export declare function f(): string; export declare const a: string;'),
      release('export declare function f(): number;'),
    );
    // A name is missing from each file that listed it; a changed one is one declaration.
    expect(result.map((c) => c.symbolPath).sort()).toEqual(['./api#a', 'a', 'f']);
  });

  it('leaves the surface of another package to that package', async () => {
    const release = (dep: string) => ({
      'index.d.ts': "export * as dep from 'dep'; export declare const own: string;",
      'node_modules/dep/package.json': JSON.stringify({ name: 'dep', types: './index.d.ts' }),
      'node_modules/dep/index.d.ts': dep,
    });
    expect(await changes(release('export declare const a: string, b: string;'), release('export declare const a: string;')))
      .toEqual([]);
  });

  it('reports a change once when a namespace repeats the direct exports', async () => {
    const barrel = "import * as z from './api.js'; export { z }; export * from './api.js'; export default z;";
    const result = await changes(
      { 'index.d.ts': barrel, 'api.d.ts': 'export declare const a: string; export declare function f(): string;' },
      { 'index.d.ts': barrel, 'api.d.ts': 'export declare function f(): number;' },
    );
    expect(result.map((c) => c.symbolPath).sort()).toEqual(['a', 'f']);
  });

  it('reports a change once when a class namespace lists the type twice', async () => {
    const release = (type: string) => `
      export {};
      export declare class Chat {}
      interface Part { ttl: ${type} }
      export declare namespace Chat { export { type Part as Part }; namespace Nested { export { type Part as Part }; } }
    `;
    expect((await changes(release('string'), release('number'))).map((c) => c.symbolPath)).toEqual(['Chat.Part.ttl']);
  });

  it('names a nested namespace by its direct path', async () => {
    const barrel = "import * as z from './api.js'; export { z }; export * from './api.js';";
    const result = await changes(
      { 'index.d.ts': barrel, 'api.d.ts': 'export declare namespace util { function f(): string; }' },
      { 'index.d.ts': barrel, 'api.d.ts': 'export declare namespace util { function f(): number; }' },
    );
    expect(result.map((c) => c.symbolPath)).toEqual(['util.f']);
  });

  it('still reports a name that only the namespace lost', async () => {
    const api = 'export declare const a: string, b: string;';
    const result = await changes(
      { 'index.d.ts': "export * as ns from './api.js'; export * from './api.js';", 'api.d.ts': api },
      { 'index.d.ts': "export * as ns from './other.js'; export * from './api.js';", 'api.d.ts': api, 'other.d.ts': "export { a } from './api.js';" },
    );
    expect(result).toEqual([expect.objectContaining({ kind: 'export-removed', symbolPath: 'ns.b' })]);
  });

  it('does not let a module augmentation replace the namespace it extends', async () => {
    const symbols = (await snapshot({
      'index.d.ts': "export * as ns from './api.js';",
      'api.d.ts': "export * from './schema.js';",
      'schema.d.ts': 'export interface A { a: string } export interface B { b: string }',
      'augment.d.ts': "declare module './api.js' { interface A { extra: string } } export {};",
    })).entrypoints['.'];
    expect(symbols.ns).toMatchObject({ symbols: {
      A: { properties: [{ name: 'a' }] },
      B: { properties: [{ name: 'b' }] },
    } });
  });

  it('leaves out what an optional file adds to an interface', async () => {
    const release = (member: string, optional: string) => ({
      'index.d.ts': `export * from './api.js';`,
      'api.d.ts': `export interface A { ${member} }`,
      'canary.d.ts': `export {}; declare module './api.js' { interface A { ${optional} } }`,
    });
    expect(await changes(release('a: string; b: string', ''), release('a: string', 'b: string')))
      .toEqual([expect.objectContaining({ kind: 'property-removed', symbolPath: 'A.b', confidence: 'proven' })]);
  });

  it('does not report a member another optional file adds as removed', async () => {
    const optional = {
      'canary.d.ts': "export {}; declare module './api.js' { interface P { a: string } }",
      'experimental.d.ts': "export {}; declare module './api.js' { interface P { b: string } }",
    };
    expect(await changes(
      { 'index.d.ts': "export * from './api.js';", 'api.d.ts': 'export {};', ...optional },
      { 'index.d.ts': "export * from './api.js';", 'api.d.ts': 'export interface P { a: string }', ...optional },
    )).toEqual([]);
  });

  it('finishes on files that re-export each other', async () => {
    const symbols = (await snapshot({
      'index.d.ts': "export * as b from './b.js'; export declare const a: string;",
      'b.d.ts': "export * as a from './index.js'; export declare const c: string;",
    })).entrypoints['.'];
    expect(Object.keys(symbols).sort()).toEqual(['a', 'b']);
  });
});

describe('a tarball that ships its source', () => {
  const release = (sub: string, extra: Record<string, string> = {}) => {
    const dir = write({
      'package.json': JSON.stringify({
        name: 'pkg', types: './dist/index.d.ts',
        exports: { '.': { types: './dist/index.d.ts' }, './sub': { import: './dist/sub.js' } },
      }),
      'dist/index.d.ts': 'export declare const root: string;',
      'dist/sub.d.ts': sub,
      'src/index.ts': 'export const root = 1; export const sourceOnly = 1;',
      ...extra,
    });
    // What `resolveNpmSpec` writes for every tarball.
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { strict: true, module: 'ESNext', moduleResolution: 'bundler' }, include: ['**/*.d.ts'],
    }));
    return { projectPath: dir, tmpDir: dir };
  };
  const run = () => compare({ oldSource: { type: 'npm', spec: 'pkg@1.0.0' }, newSource: { type: 'npm', spec: 'pkg@1.0.1' } });

  it('is read from the declarations its exports map names', async () => {
    vi.spyOn(npm, 'resolveNpmSpec')
      .mockReturnValueOnce(release('export declare const a: string, b: string;'))
      .mockReturnValueOnce(release('export declare const a: string;', { 'src/index.ts': 'export const root = 2;' }));
    expect((await run()).changes).toEqual([expect.objectContaining({ kind: 'export-removed', symbolPath: './sub#b' })]);
  });

  it('is not loaded through the tsconfig.json it was built with', () => {
    const dir = write({
      'package/package.json': JSON.stringify({ name: 'pkg', types: './index.d.ts' }),
      'package/index.d.ts': 'export declare const a: string;',
      'package/tsconfig.json': JSON.stringify({ include: ['src'] }),
    });
    execFileSync('tar', ['-czf', 'pkg.tgz', 'package'], { cwd: dir });
    const pack = `require('fs').copyFileSync(${JSON.stringify(path.join(dir, 'pkg.tgz'))}, 'pkg.tgz'); console.log('[{"filename":"pkg.tgz"}]')`;
    vi.spyOn(npmCli, 'npmCommand').mockReturnValue([process.execPath, ['-e', pack]]);
    const { projectPath, tmpDir } = npm.resolveNpmSpec('pkg@1.0.0');
    dirs.push(tmpDir);
    expect(JSON.parse(fs.readFileSync(path.join(projectPath, 'tsconfig.json'), 'utf8')).include).toContain('**/*.d.ts');
  });

  it('is read from a declaration that sits next to its source', async () => {
    const beside = (dts: string, source: string) =>
      release('export {};', { 'dist/index.d.ts': dts, 'dist/index.ts': source });
    vi.spyOn(npm, 'resolveNpmSpec')
      .mockReturnValueOnce(beside('export declare const a: string;', 'export const a = 1;'))
      .mockReturnValueOnce(beside('export declare const a: string;', 'export const b = 1;'));
    expect((await run()).changes).toEqual([]);
  });

  it('keeps its subpaths when a declaration refers to the source', async () => {
    const mixed = (sub: string) => release(sub, { 'dist/index.d.ts': "export * from '../src/index.js';" });
    vi.spyOn(npm, 'resolveNpmSpec')
      .mockReturnValueOnce(mixed('export declare const a: string, b: string;'))
      .mockReturnValueOnce(mixed('export declare const a: string;'));
    expect((await run()).changes).toEqual([expect.objectContaining({ symbolPath: './sub#b' })]);
  });

  it('falls back to source when it ships nothing else', async () => {
    const sourceOnly = (body: string) => {
      const dir = write({ 'package.json': JSON.stringify({ name: 'pkg', types: './src/index.ts' }), 'src/index.ts': body });
      fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ include: ['**/*.d.ts'] }));
      return { projectPath: dir, tmpDir: dir };
    };
    vi.spyOn(npm, 'resolveNpmSpec')
      .mockReturnValueOnce(sourceOnly('export const a = 1, b = 1;'))
      .mockReturnValueOnce(sourceOnly('export const a = 1;'));
    expect((await run()).changes).toEqual([expect.objectContaining({ kind: 'export-removed', symbolPath: 'b' })]);
  });
});
