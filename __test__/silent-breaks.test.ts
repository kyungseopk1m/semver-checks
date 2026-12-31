import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Project, ts } from 'ts-morph';
import { compare, diff, extract } from '../src/index.js';
import { describeUnusableSnapshot } from '../src/extract/api-snapshot.js';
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
  {
    name: 'a property of a callable constant typed by a private name',
    before: 'type F = { (): void; version: string }; export declare const f: F; export {};',
    after: 'type F = { (): void }; export declare const f: F; export {};',
    consumer: `${lib} lib.f.version;`,
    expected: { kind: 'export-removed', symbolPath: 'f.version' },
  },
  {
    name: 'a key dropped from one member of a discriminated union',
    before: "export declare function f(o: { kind: 'a'; x?: string } | { kind: 'b'; x?: string }): void;",
    after: "export declare function f(o: { kind: 'a' } | { kind: 'b'; x?: string }): void;",
    consumer: `${lib} lib.f({ kind: 'a', x: '' });`,
    expected: { kind: 'param-type-changed', symbolPath: 'f.o' },
  },
  {
    name: 'a named key next to a numeric index signature',
    before: 'export declare function f(o: { [n: number]: string; a?: string }): void;',
    after: 'export declare function f(o: { [n: number]: string }): void;',
    consumer: `${lib} lib.f({ a: '' });`,
    expected: { kind: 'param-type-changed', symbolPath: 'f.o' },
  },
  {
    name: 'an optional key a method used to take',
    before: 'export declare const c: { send(o: { a?: string; b: number }): void };',
    after: 'export declare const c: { send(o: { b: number }): void };',
    consumer: `${lib} lib.c.send({ a: '', b: 0 });`,
    expected: { kind: 'variable-type-changed', symbolPath: 'c' },
  },
  {
    name: 'an optional argument a returned method used to take',
    before: 'export declare function f(): { send(x?: string): void };',
    after: 'export declare function f(): { send(): void };',
    consumer: `${lib} lib.f().send('');`,
    expected: { kind: 'return-type-changed', symbolPath: 'f' },
  },
  {
    name: 'rest arguments narrowed to one',
    before: 'export declare function f(): { send(...x: string[]): void };',
    after: 'export declare function f(): { send(x: string): void };',
    consumer: `${lib} lib.f().send('', '');`,
    expected: { kind: 'return-type-changed', symbolPath: 'f' },
  },
  {
    name: 'an argument a rest parameter no longer takes',
    before: 'export declare function f(): { send(x: string): void };',
    after: 'export declare function f(): { send(...x: number[]): void };',
    consumer: `${lib} lib.f().send('');`,
    expected: { kind: 'return-type-changed', symbolPath: 'f' },
  },
  {
    name: 'an `export =` class that became abstract',
    before: 'declare class C { x: string } declare namespace C { const v: string } export = C;',
    after: 'declare abstract class C { x: string } declare namespace C { const v: string } export = C;',
    consumer: "import C from './pkg/index.js'; new C();",
    expected: { kind: 'class-became-abstract', symbolPath: 'default' },
  },
];

const needReview: Break[] = [
  {
    name: 'a callable constant whose property became readonly',
    before: 'export declare const f: { (): void; version: string };',
    after: 'export declare const f: { (): void; readonly version: string };',
    consumer: `${lib} lib.f.version = '';`,
    expected: { kind: 'variable-type-changed', symbolPath: 'f.version' },
  },
  {
    name: 'a lost protected static member',
    before: 'export declare class C { protected static p: string }',
    after: 'export declare class C {}',
    consumer: `${lib} class D extends lib.C { f() { return D.p; } }`,
    expected: { kind: 'class-property-removed', symbolPath: 'C.p' },
  },
  {
    name: 'a call signature an interface merged into a class',
    before: 'export interface C { (): string } export declare class C {}',
    after: 'export interface C {} export declare class C {}',
    consumer: `${lib} new lib.C()();`,
    expected: { kind: 'interface-call-signature-changed', symbolPath: 'C' },
  },
  {
    name: 'an optional method of a merged class that became required',
    before: 'export interface C { foo?(): void } export declare class C {}',
    after: 'export interface C { foo(): void } export declare class C {}',
    consumer: `${lib} const c: lib.C = {};`,
    expected: { kind: 'class-property-became-required', symbolPath: 'C.foo' },
  },
  {
    name: 'a constant that became a namespace without one of its members',
    before: 'export interface F { x: string } export declare const F: { readonly a: string; readonly b: string };',
    after: 'export interface F { x: string } export declare namespace F { const a: string }',
    consumer: `${lib} lib.F.b;`,
    expected: { kind: 'export-removed', symbolPath: 'typeof F' },
  },
];

describe('breaks that used to read as patch', () => {
  it.each(breaks)('proves $name', async ({ before, after, consumer, expected }) => {
    expect([compiles(before, consumer), compiles(after, consumer)]).toEqual([true, false]);
    expect(await changes(before, after)).toContainEqual(expect.objectContaining({ ...expected, severity: 'major', confidence: 'proven' }));
  });

  it.each(needReview)('flags $name for review', async ({ before, after, consumer, expected }) => {
    expect([compiles(before, consumer), compiles(after, consumer)]).toEqual([true, false]);
    const result = await changes(before, after);
    expect(result).toContainEqual(expect.objectContaining({ ...expected, severity: 'major', confidence: 'heuristic' }));
    expect(result.filter((c) => c.confidence === 'proven')).toEqual([]);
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
    ['a callable constant given a named type', 'export declare const f: { (): void; version: string };', 'type F = { (): void; version: string }; export declare const f: F; export {};'],
    ['a callable constant typed by an interface', 'export declare const f: { (): void; version: string };', 'interface F { (): void; version: string } export declare const f: F; export {};'],
    ['an argument turned into rest arguments', 'export declare function f(): { send(x: string): void };', 'export declare function f(): { send(...x: string[]): void };'],
    ['arguments written as a union of tuples', 'export declare function f(): { send(a: string): void };', 'export declare function f(): { send(...x: [string] | [string, number]): void };'],
    ['a numeric key covered by an index signature', 'export declare function f(o: { [n: number]: string | undefined; 0?: string; x: number }): void;', 'export declare function f(o: { [n: number]: string | undefined; x: number }): void;'],
    ['a key another member of a plain union accepts', 'export declare function f(o: { a: string; x?: string } | { b: string; x?: string }): void;', 'export declare function f(o: { a: string } | { b: string; x?: string }): void;'],
    ['a class and its interface in the other order', 'export interface C { (): string; foo?(): void } export declare class C {}', 'export declare class C {} export interface C { (): string; foo?(): void }'],
    ['an implemented abstract member', 'export declare abstract class C { abstract a(): void }', 'export declare abstract class C { a(): void }'],
  ];
  it.each(same)('reports no break for %s', async (_name, before, after) => {
    expect((await changes(before, after)).filter((c) => c.severity === 'major' && !c.kind.startsWith('class-heritage'))).toEqual([]);
  });
});

describe('members that move between an interface and an unexported base', () => {
  const own = 'export interface I { a: string; f(): void }';
  const moved = 'declare namespace N { interface B { a: string; f(): void } } export interface I extends N.B {} export {};';

  it.each([['up', own, moved], ['down', moved, own]])('needs review when they move %s', async (_name, before, after) => {
    const result = await changes(before, after);
    expect(result.filter((c) => c.symbolPath === 'I.a' || c.symbolPath === 'I.f')).toHaveLength(2);
    expect(result.filter((c) => c.confidence === 'proven')).toEqual([]);
  });

  it('proves the removal of a member the base does not have', async () => {
    expect(await changes('export interface I { a: string; b: string }', moved)).toContainEqual(
      expect.objectContaining({ kind: 'property-removed', symbolPath: 'I.b', confidence: 'proven' }));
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

  it.each([['constant', 'namespace', 0], ['namespace', 'constant', 1]])(
    'does not prove a removal when a %s becomes a %s', async (_from, _to, first) => {
      const forms = [
        'export interface F { x: string } export declare const F: { readonly a: string };',
        'export interface F { x: string } export declare namespace F { const a: string }',
      ];
      const result = await changes(forms[first], forms[1 - first]);
      expect(result).toEqual([expect.objectContaining({ symbolPath: 'typeof F', confidence: 'heuristic' })]);
    });

  it('proves a value that only a namespace lost, before and after a JSON round trip', async () => {
    const before = await snapshot({
      'index.d.ts': "export * as ns from './api.js'; export * from './api.js';",
      'api.d.ts': 'export interface F { a: string } export declare const F: { new (): F };',
    });
    const after = await snapshot({
      'index.d.ts': "export * as ns from './api.js'; export declare class F { a: string }",
      'api.d.ts': 'export interface F { a: string }',
    });
    for (const [b, a] of [[before, after], JSON.parse(JSON.stringify([before, after]))]) {
      expect(diff(b, a).changes).toContainEqual(
        expect.objectContaining({ kind: 'export-removed', symbolPath: 'ns.typeof F', confidence: 'proven' }));
    }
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

  it('reads files that re-export each other the same way in any order', async () => {
    const release = (order: string[], y: string) => ({
      'package.json': JSON.stringify({ name: 'pkg', exports: Object.fromEntries(order.map((k) => [`./${k}`, { types: `./${k}.d.ts` }])) }),
      'a.d.ts': "export * as b from './b.js'; export declare const x: string;",
      'b.d.ts': `export * as a from './a.js'; export declare const y: ${y};`,
    });
    expect(await changes(release(['a', 'b'], 'string'), release(['b', 'a'], 'string'))).toEqual([]);
    expect(await changes(release(['a', 'b'], 'string'), release(['b', 'a'], 'number')))
      .toContainEqual(expect.objectContaining({ kind: 'variable-type-changed', confidence: 'proven' }));
  });

  it('keeps what a file the entry point imports adds to an interface', async () => {
    const release = (own: string, added: string) => ({
      'index.d.ts': `import './extra.js'; export interface I { a: string; ${own} }`,
      'extra.d.ts': `export {}; declare module './index.js' { interface I { ${added} } }`,
    });
    expect(await changes(release('b: string', 'c: string'), release('', 'b: string; c: string'))).toEqual([]);
    expect(await changes(release('', 'b: string; c: string'), release('', 'c: string')))
      .toEqual([expect.objectContaining({ kind: 'property-removed', symbolPath: 'I.b', confidence: 'proven' })]);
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

  it('is read from the next condition when the declared types were not published', async () => {
    const missing = (dts: string) => release('export {};', {
      'package.json': JSON.stringify({ name: 'pkg', exports: { '.': { types: './dist/mjs/index.d.ts', import: './dist/run.js' } } }),
      'dist/run.d.ts': dts,
    });
    vi.spyOn(npm, 'resolveNpmSpec')
      .mockReturnValueOnce(missing('export declare const a: string, gone: string;'))
      .mockReturnValueOnce(missing('export declare const a: string;'));
    expect((await run()).changes).toEqual([expect.objectContaining({ kind: 'export-removed', symbolPath: 'gone' })]);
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

describe('second review', () => {
  const oneBreak = async (before: Files, after: Files, consumer: string) => {
    expect(compiles(before, consumer)).toBe(true);
    expect(compiles(after, consumer)).toBe(false);
    return changes(before, after);
  };
  const compatible = async (before: Files, after: Files, consumer: string) => {
    expect(compiles(before, consumer)).toBe(true);
    expect(compiles(after, consumer)).toBe(true);
    return changes(before, after);
  };

  it.each([
    ['a member of a tuple union', '...x: [string] | [number]', '...x: [string]', '1'],
    ['a literal member of a tuple union', '...x: [string] | [number]', '...x: [string] | [1]', '2'],
    ['an array narrowed to tuples', '...x: string[]', "...x: ['a'] | ['b']", "'c'"],
    ['a union split over tuples', 'x: string | number', '...x: [string] | [number]', '1 as string | number'],
    ['the longer of two tuples', '...x: [string] | [string, number]', '...x: [string]', "'a', 1"],
    ['the open end of a tuple', '...x: [string, ...number[]]', '...x: [string]', "'a', 1"],
    ['a combination of readonly tuples', '...x: readonly [string, number] | readonly [string, string] | readonly [number, number]', '...x: readonly [string, string] | readonly [number, number]', "'a', 1"],
    ['a longer list', '...x: string[]', '...x: [string] | [string, string]', "'a', 'a', 'a'"],
    ['the end of a long tuple', '...x: [string, string, string, number]', 'x: string, ...r: string[]', "'a', 'a', 'a', 1"],
    ['a combination of two tuples', '...x: [string, number] | [string, string] | [number, number]', '...x: [string, string] | [number, number]', "'a', 1"],
    ['the last type of an open tuple', '...x: [...string[], number]', '...x: [...string[], string]', '1'],
  ])('reports rest arguments that lost %s', async (_, before, after, arg) => {
    const f = (x: string) => `export declare function f(): { send(${x}): void };`;
    expect(await oneBreak(f(before), f(after), `${lib} lib.f().send(${arg});`))
      .toContainEqual(expect.objectContaining({ kind: 'return-type-changed', symbolPath: 'f', severity: 'major', confidence: 'proven' }));
  });

  it('accepts a union of literals split over tuples', async () => {
    const f = (x: string) => `export declare function f(): { send(${x}): void };`;
    expect(await compatible(f("x: 'a' | 'b'"), f("...x: ['a'] | ['b']"), `${lib} lib.f().send('a' as 'a' | 'b');`)).toEqual([]);
  });

  it('does not let a symbol index signature cover a string key', async () => {
    const f = (x: string) => `export declare function f(): { [s: symbol]: string; ${x} };`;
    expect(await oneBreak(f('x?: string'), f(''), `${lib} lib.f().x;`))
      .toContainEqual(expect.objectContaining({ kind: 'return-type-changed', confidence: 'proven' }));
  });

  it.each([
    ['a boolean key', 'true', 'false', 'true'],
    ['a key with several literals', "'a' | 'b'", "'c' | 'd'", "'a'"],
  ])('tells union members apart by %s', async (_, one, other, value) => {
    const f = (x: string) => `export declare function f(o: { ok: ${one}; ${x} } | { ok: ${other}; x?: string }): void;`;
    const result = await oneBreak(f('x?: string'), f(''), `${lib} lib.f({ ok: ${value}, x: 's' });`);
    expect(result).toContainEqual(expect.objectContaining({ symbolPath: 'f.o', severity: 'major', confidence: 'proven' }));
  });

  it('follows a namespace that starts to repeat a module around it', async () => {
    const release = (b: string) => ({
      'index.d.ts': "export * as b from './b.js'; export declare const x: string;",
      'extra.d.ts': 'export declare const y: string;',
      'b.d.ts': `export * as a from './${b}.js';`,
    });
    expect(await oneBreak(release('extra'), release('index'), `${lib} lib.b.a.y;`))
      .toContainEqual(expect.objectContaining({ kind: 'export-removed', symbolPath: 'b.a.y', severity: 'major', confidence: 'proven' }));
  });

  it.each([
    ['instance', 'protected static x: string;'],
    ['static', 'protected x: string;'],
  ])('reports a removed protected %s member that shares its name', async (side, kept) => {
    const both = 'export declare class C { protected static x: string; protected x: string; }';
    const read = side === 'instance' ? 'f() { return this.x; }' : 'static f() { return this.x; }';
    expect(await oneBreak(both, `export declare class C { ${kept} }`, `${lib} class D extends lib.C { ${read} }`))
      .toEqual([expect.objectContaining({ kind: 'class-property-removed', symbolPath: 'C.x', confidence: 'heuristic' })]);
  });

  it('reports a protected member replaced by a public static one', async () => {
    expect(await oneBreak('export declare class C { protected x: string; }', 'export declare class C { static x: string; }',
      `${lib} class D extends lib.C { f() { return this.x; } }`))
      .toContainEqual(expect.objectContaining({ kind: 'class-property-removed', symbolPath: 'C.x' }));
  });

  it.each(['a', 'b'])('reads the same augmentations from ./%s whatever the order of the exports map', async (importer) => {
    const release = (order: string[]) => ({
      'package.json': JSON.stringify({ name: 'pkg', exports: Object.fromEntries(order.map((k) => [`./${k}`, { types: `./${k}.d.ts` }])) }),
      'a.d.ts': `${importer === 'a' ? "import './extra.js';" : ''} export interface I { a: string }`,
      'extra.d.ts': "export {}; declare module './a.js' { interface I { b: string } }",
      'b.d.ts': `${importer === 'b' ? "import './extra.js';" : ''} export declare const v: number;`,
    });
    expect(await changes(release(['a', 'b']), release(['b', 'a']))).toEqual([]);
  });

  it('reports a member only the declaring subpath loads', async () => {
    const release = (added: string) => ({
      'package.json': JSON.stringify({ name: 'pkg', exports: { '.': { types: './index.d.ts' }, './a': { types: './a.d.ts' } } }),
      'index.d.ts': 'export declare const v: number;',
      'a.d.ts': "import './extra.js'; export interface I { a: string }",
      'extra.d.ts': `export {}; declare module './a.js' { interface I { ${added} } }`,
    });
    expect(await changes(release('b: string'), release('')))
      .toEqual([expect.objectContaining({ kind: 'property-removed', symbolPath: './a#I.b' })]);
  });

  describe('with a type that another file extends', () => {
    const manifest = JSON.stringify({ name: 'pkg', exports: { '.': { types: './index.d.ts' }, './api': { types: './api.d.ts' } } });

    it('reports a member that only the root still loads', async () => {
      const release = (own: string, added: string) => ({
        'package.json': manifest,
        'index.d.ts': "export declare function create(): import('./extra.js').Client;",
        'api.d.ts': `export interface Api { id: number; ${own} }`,
        'extra.d.ts': `import type { Api } from './api.js'; export interface Client { api: Api } ${added}`,
      });
      expect(await changes(release('x: string', ''), release('', "declare module './api.js' { interface Api { x: string } }")))
        .toContainEqual(expect.objectContaining({ kind: 'property-removed', symbolPath: './api#Api.x', severity: 'major' }));
    });

    it('keeps a member that the subpath still loads', async () => {
      const release = (load: string) => ({
        'package.json': manifest,
        'index.d.ts': "export declare function create(): import('./client.js').Client; export * as all from './api.js';",
        'api.d.ts': "import './plugin.js'; export { Api } from './core.js';",
        'core.d.ts': 'export interface Api { id: number }',
        'plugin.d.ts': "import './core.js'; declare module './core.js' { interface Api { x: string } }",
        'client.d.ts': `${load} export interface Client { id: number }`,
      });
      expect(await changes(release("import './plugin.js';"), release(''))).toEqual([]);
    });

    it.each([
      ['pkg', '/// <reference types="pkg/plugin" />'],
      ['@org/pkg', '/// <reference types="@org/pkg/plugin" />'],
      ['pkg', "import 'pkg/plugin';"],
    ])('keeps a member that %s without an exports map loads by its own name', async (name, load) => {
      const release = (index: string) => ({
        'package.json': JSON.stringify({ name, types: './index.d.ts' }),
        'index.d.ts': `${index}\nexport { Api } from './core.js';`,
        'core.d.ts': 'export interface Api { id: number }',
        'plugin.d.ts': "import './core.js'; declare module './core.js' { interface Api { x: string } }",
      });
      expect(await changes(release("import './plugin.js';"), release(load))).toEqual([]);
    });

    describe('through typesVersions', () => {
      const release = (versions: boolean, core: string, files: Record<string, string>) => ({
        'package.json': JSON.stringify({ name: 'pkg', types: './index.d.ts',
          ...(versions ? { typesVersions: { '*': { plugin: ['types/plugin.d.ts'] } } } : {}) }),
        'index.d.ts': "import 'pkg/plugin'; export { Api } from './core.js';",
        'core.d.ts': `export interface Api { id: number; ${core} }`,
        ...files,
      });
      const plugin = (from: string) => `import '${from}/core.js'; declare module '${from}/core.js' { interface Api { x: string } }`;

      it('keeps a member whose file moved', async () => {
        expect(await changes(release(false, '', { 'plugin.d.ts': plugin('.') }), release(true, '', { 'types/plugin.d.ts': plugin('..') })))
          .toEqual([]);
      });

      it('reports a removed member that only a file nobody loads still adds', async () => {
        const files = { 'plugin.d.ts': plugin('.'), 'types/plugin.d.ts': 'export {};' };
        expect(await changes(release(true, 'x: string', files), release(true, '', files)))
          .toEqual([expect.objectContaining({ kind: 'property-removed', symbolPath: 'Api.x' })]);
      });
    });

    it.each([
      ['a types reference', '/// <reference types="pkg/plugin" />'],
      ['a path reference without an extension', '/// <reference path="./plugin" />'],
    ])('keeps a member loaded through %s', async (_, load) => {
      const release = (api: string) => ({
        'package.json': JSON.stringify({ name: 'pkg', exports: Object.fromEntries(
          ['.', './api', './plugin'].map((k) => [k, { types: k === '.' ? './index.d.ts' : `${k}.d.ts` }])) }),
        'index.d.ts': "import './plugin.js'; export { Api } from './core.js';",
        'api.d.ts': `${api}\nexport { Api } from './core.js';`,
        'core.d.ts': 'export interface Api { id: number }',
        'plugin.d.ts': "import './core.js'; declare module './core.js' { interface Api { x: string } }",
      });
      expect(await changes(release("import './plugin.js';"), release(load))).toEqual([]);
    });

    it('keeps a member loaded through a reference path', async () => {
      const release = (index: string) => ({
        'index.d.ts': `${index} export { Api } from './core.js';`,
        'core.d.ts': 'export interface Api { id: number }',
        'extra.d.ts': "export interface Opt { a: 1 } declare module './core.js' { interface Api { x: string } }",
      });
      expect(await changes(release("export declare const o: import('./extra.js').Opt;"), release('/// <reference path="./extra.d.ts" />\nexport declare const o: { a: 1 };')))
        .not.toContainEqual(expect.objectContaining({ kind: 'property-removed' }));
    });

    it.each([
      ['a namespace', "export * as ns from './core.js';", './api#ns.Api.x'],
      ['a namespace around it', "export * as mid from './mid.js';", './api#mid.core.Api.x'],
    ])('reads %s again for an entry point that loads other files', async (_, api, symbolPath) => {
      const release = (added: string) => ({
        'package.json': manifest,
        'index.d.ts': "import './plugin.js'; export * as ns from './core.js'; export * as mid from './mid.js';",
        'api.d.ts': api,
        'mid.d.ts': "export * as core from './core.js';",
        'core.d.ts': `export interface Api { id: number; ${added} }`,
        'plugin.d.ts': `import './core.js'; declare module './core.js' { interface Api { ${added ? '' : 'x: string'} } }`,
      });
      const result = await changes(release('x: string'), release(''));
      expect(result.map((c) => c.symbolPath)).toEqual([symbolPath]);
    });
  });

  it.each([
    ['Readonly', 'let debug: boolean;', '(() => void) & Readonly<{ debug: boolean }>', 'lib.f.debug = true;'],
    ['a getter', 'let debug: boolean;', '{ (): void; get debug(): boolean }', 'lib.f.debug = true;'],
    ['a nested Readonly', 'let config: { debug: boolean };', '{ (): void; config: Readonly<{ debug: boolean }> }', 'lib.f.config.debug = true;'],
    ['a narrower setter', 'let token: string | undefined;', '{ (): void; get token(): string | undefined; set token(v: string) }', 'lib.f.token = undefined;'],
    ['a receiver on one overload', 'function reset(): void; function reset(v: string): void;', '{ (): void; reset(this: { a: 1 }): void; reset(v: string): void }', 'const { reset } = lib.f; reset();'],
    ['a receiver and an overload', 'function reset(): void;', '{ (): void; reset(this: { a: 1 }): void; reset(v: string): void }', 'const { reset } = lib.f; reset();'],
    ['a receiver and a wider parameter', 'function reset(v: string): void;', '{ (): void; reset(this: { a: 1 }, v: string | number): void }', "const { reset } = lib.f; reset('a');"],
    ['a receiver on one generic overload', 'function parse<T extends string>(v: T): T; function parse<T extends number>(v: T): T;', '{ (): void; parse<T extends string>(this: { a: 1 }, v: T): T; parse<T extends number>(v: T): T }', "const { parse } = lib.f; parse('a');"],
    ['a receiver', 'function reset(): void;', '{ (): void; reset(this: { a: 1 }): void }', 'const { reset } = lib.f; reset();'],
  ])('reports a namespace member that gains %s in a callable constant', async (_, member, after, use) => {
    const result = await oneBreak(`export declare function f(): void; export declare namespace f { ${member} }`, `export declare const f: ${after};`, `${lib} ${use}`);
    expect(result).toContainEqual(expect.objectContaining({ severity: 'major', confidence: 'heuristic' }));
  });

  it('reports an added overload with a receiver as minor', async () => {
    const release = (more: string) => `export declare const f: { (): void; reset(): void; ${more} };`;
    expect(await compatible(release(''), release('reset(this: { a: 1 }, v: string): void'), `${lib} const { reset } = lib.f; reset();`))
      .toEqual([expect.objectContaining({ kind: 'overload-added', severity: 'minor' })]);
  });

  it('accepts a nested property that was already readonly', async () => {
    const release = (config: string) => `export declare const o: { config: ${config} };`;
    expect(await compatible(release('{ readonly debug: boolean; level?: 1 }'), release('Readonly<{ debug: boolean; level?: 1 | undefined }>'),
      `${lib} lib.o.config.debug;`)).toEqual([expect.objectContaining({ message: expect.stringContaining("'config.level' became readonly") })]);
  });

  it.each([
    ['a callback', (t: string) => `() => ${t}`, "() => ({ id: 'a', debug: true })"],
    ['an async callback', (t: string) => `() => Promise<${t}>`, "async () => ({ id: 'a', debug: true })"],
    ['a promise', (t: string) => `Promise<${t}>`, "Promise.resolve({ id: 'a', debug: true })"],
  ])('asks for review when a key is dropped from what %s supplies', async (_, type, argument) => {
    const release = (keys: string) => `export declare function g(o: ${type(`{ id: string; ${keys} }`)}): void;`;
    expect(await compatible(release('debug?: boolean'), release(''), `${lib} lib.g(${argument});`))
      .toEqual([expect.objectContaining({ severity: 'major', confidence: 'heuristic' })]);
  });

  it('reports a callback argument that became readonly', async () => {
    const release = (key: string) => `export declare function g(o: (x: { ${key}: string }) => void): void;`;
    expect(await oneBreak(release('id'), release('readonly id'), `${lib} lib.g((x) => { x.id = ''; });`))
      .toEqual([expect.objectContaining({ severity: 'major', confidence: 'heuristic' })]);
  });

  it('accepts a setter that was already narrower', async () => {
    const release = (more: string) => `export declare const f: { (): void; get token(): string | undefined; set token(v: string); ${more} };`;
    expect((await changes(release(''), release('x: string'))).filter((c) => c.severity === 'major')).toEqual([]);
  });

  it.each([
    ['another overload', (keys: string) => `export declare function g(o: { id: string; ${keys} }): void; export declare function g(o: Record<string, unknown>): void;`, "lib.g({ id: 'a', debug: true });"],
    ['another overload of a method', (keys: string) => `export declare class C { m(o: { id: string; ${keys} }): void; m(o: Record<string, unknown>): void; }`, "new lib.C().m({ id: 'a', debug: true });"],
    ['another constructor', (keys: string) => `export declare class C { constructor(o: { id: string; ${keys} }); constructor(o: Record<string, unknown>); }`, "new lib.C({ id: 'a', debug: true });"],
    ['another overload of an interface method', (keys: string) => `export interface I { m(o: { id: string; ${keys} }): void; m(o: Record<string, unknown>): void }`, "declare const i: lib.I; i.m({ id: 'a', debug: true });"],
    ['another union member', (keys: string) => `export declare function g(o: { data: { id: string; ${keys} } } | { data: { id: number; debug?: boolean } }): void;`, "lib.g({ data: { id: 'a', debug: true } });"],
  ])('asks for review when %s still takes a dropped key', async (_, release, use) => {
    const result = await compatible(release('debug?: boolean'), release(''), `${lib} ${use}`);
    expect(result.length).toBeGreaterThan(0);
    for (const change of result) expect(change).toMatchObject({ severity: 'major', confidence: 'heuristic' });
  });

  it('accepts an overload with a receiver next to the same one without', async () => {
    const release = (more: string) => `export declare const f: { (): void; reset(): void; ${more} };`;
    expect(await compatible(release(''), release('reset(this: { a: 1 }): void'), `${lib} const { reset } = lib.f; reset();`))
      .toEqual([expect.objectContaining({ kind: 'overload-added', severity: 'minor' })]);
  });

  it('accepts a wider parameter next to an overload with a receiver', async () => {
    const release = (type: string) => `export declare const f: { (): void; reset(v: ${type}): void; reset(this: { a: 1 }, v: number): void };`;
    expect(await compatible(release('string'), release('string | boolean'), `${lib} const { reset } = lib.f; reset('a');`))
      .toEqual([expect.objectContaining({ severity: 'minor' })]);
  });

  it.each([
    ['a list', (t: string) => `${t}[]`, '[X]'],
    ['one of two lists', (t: string) => `${t}[] | { id: number; debug?: boolean }[]`, '[X]'],
    ['a union member with its own key', (t: string) => `{ data: ${t} } | { rest: { debug?: boolean } }`, '{ data: X }'],
    ['a tagged union member', (t: string) => `{ k: 'a'; data: ${t} } | { k: 'b'; data: { debug?: boolean } }`, "{ k: 'a', data: X }"],
  ])('proves a key dropped from a literal in %s', async (_, type, argument) => {
    const release = (keys: string) => `export declare function g(o: ${type(`{ id: string; ${keys} }`)}): void;`;
    expect(await oneBreak(release('debug?: boolean'), release(''), `${lib} lib.g(${argument.replace('X', "{ id: 'a', debug: true }")});`))
      .toEqual([expect.objectContaining({ confidence: 'proven' })]);
  });

  it('accepts a receiver that was already there', async () => {
    const release = (more: string) => `export declare const f: { (): void; reset(this: { a: 1 }): void; ${more} };`;
    expect((await changes(release(''), release('x: string'))).filter((c) => c.severity === 'major')).toEqual([]);
  });

  it.each([
    ['a setter of a generic type', 'Accessor<boolean>', 'lib.f.debug = true;'],
    ['a wider setter', '{ (): void; get debug(): boolean; set debug(v: boolean | string) }', 'lib.f.debug = true;'],
    ['a setter', '{ (): void; get debug(): boolean; set debug(v: boolean) }', 'lib.f.debug = true;'],
    ['a mapped type that drops readonly', '(() => void) & Writable<{ readonly debug: boolean }>', 'lib.f.debug = true;'],
    ['a receiver that may be void', '{ (): void; debug: boolean; reset(this: void | { a: 1 }): void }', 'const { reset } = lib.f; reset();'],
    ['a void receiver', '{ (): void; debug: boolean; reset(this: void): void }', 'const { reset } = lib.f; reset();'],
  ])('accepts %s in a callable constant', async (_, after, use) => {
    const before = 'export declare const f: { (): void; debug: boolean; reset(): void };';
    const type = after.includes('reset') ? after : `${after} & { reset(): void }`;
    expect(await compatible(before, `interface Accessor<T> { (): void; get debug(): T; set debug(v: T) } type Writable<T> = { -readonly [K in keyof T]: T[K] }; export declare const f: ${type}; export {};`, `${lib} ${use}`)).toEqual([]);
  });

  it('follows a callable constant property into a class', async () => {
    const release = (keyword: string) => `${keyword} P { x: string } export declare const f: (() => void) & P; export {};`;
    expect(await compatible(release('interface'), release('declare class'), `${lib} lib.f(); lib.f.x = '';`)).toEqual([]);
  });

  it('leaves out callable properties that are private or come from a dependency', async () => {
    const release = (own: string, dep: string) => ({
      'index.d.ts': `import type { Dep } from 'dep'; declare class P { x: string; ${own} } export declare const f: (() => void) & P & Dep; export {};`,
      'node_modules/dep/package.json': JSON.stringify({ name: 'dep', types: './index.d.ts' }),
      'node_modules/dep/index.d.ts': `export interface Dep { ${dep} }`,
    });
    expect(await changes(release('protected s: string; #h: string', 'd: string'), release('', ''))).toEqual([]);
  });

  it('keeps a callable constant that gains a type of the same name', async () => {
    const value = 'export declare const f: { (): void; version: string };';
    const result = await compatible(value, `export type f = string; ${value}`, `${lib} lib.f(); lib.f.version;`);
    expect(result.filter((c) => c.severity === 'major')).toEqual([]);
  });

  it('reports a function property that became readonly', async () => {
    const f = (x: string) => `export declare const f: { (): void; ${x} fn: () => void };`;
    expect(await oneBreak(f(''), f('readonly'), `${lib} lib.f.fn = () => {};`))
      .toEqual([expect.objectContaining({ symbolPath: 'f.fn', severity: 'major', confidence: 'heuristic' })]);
  });

  it('does not prove a removal when a nested object becomes a namespace', async () => {
    const result = await compatible(
      'export interface F { t: string } export declare const F: { readonly a: { readonly b: string } };',
      'export interface F { t: string } export declare namespace F { namespace a { const b: string } }',
      `${lib} lib.F.a.b;`,
    );
    expect(result.filter((c) => c.confidence === 'proven' && c.severity === 'major')).toEqual([]);
  });

  it('matches a quoted member with the unexported base it moved to', async () => {
    const own = 'interface B { b: string } export interface I extends B { "x-id": string } export {};';
    const inherited = 'interface B { b: string; "x-id": string } export interface I extends B {} export {};';
    const read = `${lib} declare const i: lib.I; i['x-id'];`;
    for (const result of [await compatible(own, inherited, read), await compatible(inherited, own, read)]) {
      expect(result.filter((c) => c.confidence === 'proven' && c.severity === 'major')).toEqual([]);
    }
  });

  it('reports a method of a merged class that became optional', async () => {
    const release = (m: string) => `export declare class C {} export interface C { ${m}(): void }`;
    expect(await oneBreak(release('m'), release('m?'), `${lib} new lib.C().m();`))
      .toContainEqual(expect.objectContaining({ symbolPath: 'C.m', severity: 'major', confidence: 'heuristic' }));
  });

  it('reads an optional method of an older snapshot as unknown', async () => {
    const now = await snapshot('export declare class C { f?(): void; }');
    const old = JSON.parse(JSON.stringify(now));
    delete old.entrypoints['.'].C.methods[0].isOptional;
    expect(diff(old, now).changes).toEqual([]);
  });

  it('prefers source behind the next condition to a later declaration', async () => {
    const release = (name: string) => {
      const dir = write({
        'package.json': JSON.stringify({ name: 'pkg', exports: { '.': { types: './dist/mjs/index.d.ts', import: './src/index.js', default: './fallback.js' } } }),
        'src/index.ts': `export const ${name} = 1;`,
        'fallback.d.ts': 'export declare const y: string;',
        'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, module: 'ESNext', moduleResolution: 'bundler' }, include: ['**/*.d.ts'] }),
      });
      return { projectPath: dir, tmpDir: dir };
    };
    vi.spyOn(npm, 'resolveNpmSpec').mockReturnValueOnce(release('x')).mockReturnValueOnce(release('y'));
    const result = await compare({ oldSource: { type: 'npm', spec: 'pkg@1.0.0' }, newSource: { type: 'npm', spec: 'pkg@1.0.1' } });
    expect(result.changes).toContainEqual(expect.objectContaining({ kind: 'export-removed', symbolPath: 'x', confidence: 'proven' }));
  });

  it('reports a name once when a module repeats the entry point', async () => {
    const release = (x: string) => ({ 'index.d.ts': `export * as b from './b.js'; ${x}`, 'b.d.ts': "export * as a from './index.js';" });
    expect((await changes(release('export declare const x: string;'), release(''))).map((c) => c.symbolPath)).toEqual(['x']);
  });

  it('accepts a protected member that a base now makes public', async () => {
    const result = await compatible(
      'export declare class C { protected x: string; }',
      'declare class B { x: string; } export declare class C extends B {} export {};',
      `${lib} class D extends lib.C { f() { return this.x; } }`,
    );
    expect(result.filter((c) => c.kind === 'class-property-removed')).toEqual([]);
  });

  it.each([
    ['interface', 'interface', 'declare const i: lib.I;'],
    ['class', 'declare class', 'const i = new lib.I();'],
  ])('finds a quoted member that an exported %s took over from its base', async (kind, keyword, read) => {
    const exported = kind === 'class' ? 'declare class' : 'interface';
    const result = await compatible(
      `${keyword} B { "x-id": string } export ${exported} I extends B {} export {};`,
      `export ${exported} I { "x-id": string }`,
      `${lib} ${read} i['x-id'];`,
    );
    expect(result.filter((c) => c.confidence === 'proven' && c.severity === 'major')).toEqual([]);
  });

  it('compares arguments past the first 32', async () => {
    const lead = Array.from({ length: 32 }, (_, i) => `a${i}: string, `).join('');
    const f = (last: string) => `export declare function f(): { send(${lead}last: ${last}): void };`;
    expect(await oneBreak(f('string | number'), f('string'), `${lib} lib.f().send(${"'', ".repeat(32)}1);`))
      .toContainEqual(expect.objectContaining({ kind: 'return-type-changed', confidence: 'proven' }));
  });

  it('does not let a subpath nobody imported add to a type', async () => {
    const release = (own: string) => ({
      'package.json': JSON.stringify({ name: 'pkg', exports: { './a': { types: './a.d.ts' }, './b': { types: './b.d.ts' } } }),
      'a.d.ts': `export interface I { a: string; ${own} }`,
      'b.d.ts': "import './extra.js'; export declare const v: number;",
      'extra.d.ts': "export {}; declare module './a.js' { interface I { b: string } }",
    });
    expect(await changes(release('b: string'), release('')))
      .toEqual([expect.objectContaining({ kind: 'property-removed', symbolPath: './a#I.b', confidence: 'proven' })]);
  });

  it('keeps what a subpath that leads to a type adds to it', async () => {
    const release = (own: string, added: string) => ({
      'package.json': JSON.stringify({ name: 'pkg', exports: { './a': { types: './a.d.ts' } } }),
      'a.d.ts': "import './extra.js'; export * from './core.js';",
      'core.d.ts': `export interface I { a: string; ${own} }`,
      'extra.d.ts': `export {}; declare module './core.js' { interface I { ${added} } }`,
    });
    expect(await changes(release('b: string', ''), release('', 'b: string'))).toEqual([]);
  });

  it('reads a string key that starts with a hash', async () => {
    const f = (x: string) => `export declare const f: { (): void; ${x} };`;
    expect(await oneBreak(f("'#x': string"), f(''), `${lib} lib.f['#x'];`))
      .toEqual([expect.objectContaining({ kind: 'export-removed', symbolPath: 'f.#x', confidence: 'proven' })]);
  });

  it('follows a callable constant property into a mapped type', async () => {
    expect(await compatible(
      'declare class P { x: string } export declare const f: (() => void) & P; export {};',
      "export declare const f: (() => void) & Record<'x', string>;",
      `${lib} lib.f(); lib.f.x = '';`,
    )).toEqual([]);
  });

  it('asks for review when a callable constant property moves to a dependency', async () => {
    const release = (index: string) => ({
      'index.d.ts': index,
      'node_modules/dep/package.json': JSON.stringify({ name: 'dep', types: './index.d.ts' }),
      'node_modules/dep/index.d.ts': 'export interface Dep { x: string }',
    });
    expect(await changes(
      release('export declare const f: { (): void; x: string };'),
      release("import type { Dep } from 'dep'; export declare const f: (() => void) & Dep;"),
    )).toEqual([expect.objectContaining({ kind: 'export-removed', symbolPath: 'f.x', confidence: 'heuristic' })]);
  });

  it.each([
    ["['x']: string", 'x: string', 'x'],
    ["'x-id': string", "'x-id': string", 'x-id'],
  ])('finds an inherited %s in the next base class', async (before, after, key) => {
    const release = (base: string, member: string) => `declare class ${base} { ${member} } export declare class C extends ${base} {} export {};`;
    const result = await compatible(release('A', before), release('B', after), `${lib} new lib.C()['${key}'];`);
    expect(result.filter((c) => c.confidence === 'proven' && c.severity === 'major')).toEqual([]);
  });

  it('keeps a protected static member apart from an instance member named after it', async () => {
    const release = (x: string) => `export declare class C { protected static x: string; ${x} }`;
    expect(await oneBreak(release("protected 'static x': number;"), release(''), `${lib} class D extends lib.C { f() { return this['static x']; } }`))
      .toEqual([expect.objectContaining({ kind: 'class-property-removed', symbolPath: 'C.static x', confidence: 'heuristic' })]);
  });

  const mesh = (size: number, reversed: boolean, x = 'string') => {
    const names = Array.from({ length: size }, (_, i) => `m${i}`);
    if (reversed) names.reverse();
    return {
      'package.json': JSON.stringify({ name: 'pkg', exports: Object.fromEntries(names.map((n) => [`./${n}`, { types: `./${n}.d.ts` }])) }),
      ...Object.fromEntries(names.map((n) => [`${n}.d.ts`,
        names.filter((o) => o !== n).map((o) => `export * as ${o} from './${o}.js';`).join('\n') + `\nexport declare const x: ${n === 'm3' ? x : 'string'};`])),
    };
  };

  it('compares modules that all re-export each other, in any order', async () => {
    const before = await snapshot(mesh(12, false));
    expect(diff(before, await snapshot(mesh(12, true))).changes).toEqual([]);
    const after = await snapshot(mesh(12, true, 'number'));
    for (const [old, now] of [[before, after], [JSON.parse(JSON.stringify(before)), JSON.parse(JSON.stringify(after))]]) {
      const result = diff(old, now);
      expect(result.recommended).toBe('major');
      expect(result.changes.some((c) => c.symbolPath === './m3#x' && c.confidence === 'proven')).toBe(true);
    }
  });

  it.each([
    ['a flat exports map', (conditions: object) => conditions],
    ['a subpath map', (conditions: object) => ({ '.': conditions })],
  ])('skips a missing types file and conditions the compiler does not apply in %s', async (_, wrap) => {
    const run = async (conditions: object, before: Record<string, string>, after: Record<string, string>) => {
      const release = (extra: Record<string, string>) => {
        const dir = write({
          'package.json': JSON.stringify({ name: 'pkg', exports: wrap({ types: './missing.d.ts', ...conditions }) }),
          'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, module: 'ESNext', moduleResolution: 'bundler' }, include: ['**/*.d.ts'] }),
          ...extra,
        });
        return { projectPath: dir, tmpDir: dir };
      };
      vi.spyOn(npm, 'resolveNpmSpec').mockReturnValueOnce(release(before)).mockReturnValueOnce(release(after));
      return (await compare({ oldSource: { type: 'npm', spec: 'pkg@1.0.0' }, newSource: { type: 'npm', spec: 'pkg@1.0.1' } })).changes;
    };
    const gone = expect.objectContaining({ kind: 'export-removed', symbolPath: 'x', confidence: 'proven' });
    const y = { 'fallback.d.ts': 'export declare const y: string;' };
    expect(await run({ import: './c.js', default: './fallback.js' },
      { 'c.ts': 'export const x = 1;', ...y }, { 'c.ts': 'export const y = 1;', ...y })).toContainEqual(gone);
    const c = { 'c.ts': 'export const v = 1;' };
    expect(await run({ require: './c.js', default: './fallback.js' },
      { ...c, 'fallback.d.ts': 'export declare const x: string;' }, { ...c, ...y })).toContainEqual(gone);
  });

  const ring = (size: number, last = 'string') => {
    const file = (i: number) => (i === 0 ? 'index' : `m${i}`);
    return Object.fromEntries(Array.from({ length: size }, (_, i) => [`${file(i)}.d.ts`,
      `export * as next from './${file((i + 1) % size)}.js'; export declare const x: ${i === size - 1 ? last : 'string'};`]));
  };

  it('compares module loops of different length', async () => {
    const before = await snapshot(ring(50));
    expect(diff(before, await snapshot(ring(51))).changes).toEqual([]);
    const broken = diff(before, await snapshot(ring(51, 'number')));
    expect(broken.recommended).toBe('major');
    expect(broken.changes).toContainEqual(expect.objectContaining({ symbolPath: `${'next.'.repeat(50)}x`, confidence: 'proven' }));
  });

  it('tells a quoted name with a dot from a nested namespace', async () => {
    const release = (...names: string[]) => ({
      'index.d.ts': `export * as a from './a.js'; ${names.map((n) => `export * as ${n} from './b.js';`).join(' ')} export declare const value: number;`,
      'a.d.ts': "export * as b from './other.js';",
      'other.d.ts': 'export declare const wrong: number;',
      'b.d.ts': "export * as self from './b.js'; export declare const right: string;",
    });
    expect(await changes(release('alias', '"a.b"'), release('"a.b"', 'alias'))).toEqual([]);

    const merged = (...names: string[]) => ({
      'index.d.ts': `import * as b from './b.js'; export declare function f(): void; export declare namespace f { export { b }; } ${names.map((n) => `export * as ${n} from './other.js';`).join(' ')}`,
      'b.d.ts': 'export declare const right: string;',
      'other.d.ts': "export * as self from './other.js'; export declare const wrong: number;",
    });
    expect(await changes(merged('z', '"f.b"'), merged('"f.b"', 'z'))).toEqual([]);
  });

  it('still flags a value inside a merged namespace when a type takes its name', async () => {
    const release = (inside: string) =>
      `export interface Config { debug: boolean } export declare function api(): void; export declare namespace api { ${inside} }`;
    const review = expect.objectContaining({ severity: 'major', confidence: 'heuristic' });
    expect(await oneBreak(release('const Config: Config;'), release('interface Config { port: number } const Config: Config;'), `${lib} lib.api.Config.debug;`))
      .toContainEqual(review);
    expect(await oneBreak(release('let config: string;'), release('interface config {} const config: string;'), `${lib} lib.api.config = 'x';`))
      .toContainEqual(review);
  });

  it.each([
    ['a class', 'interface Item { x: string } const Item: { new(): Item };', 'class Item { x: string }', 'const i: lib.api.Item = new lib.api.Item(); i.x;'],
    ['a namespace', 'interface Item { x: string } const Item: { readonly id: string };', 'interface Item { x: string } namespace Item { const id: string; }', 'const a: lib.api.Item = { x: lib.api.Item.id };'],
  ])('follows a value inside a merged namespace into %s', async (_, before, after, read) => {
    const release = (inside: string) => `export declare function api(): void; export declare namespace api { ${inside} }`;
    const result = await compatible(release(before), release(after), `${lib} ${read}`);
    expect(result.filter((c) => c.severity === 'major' && c.confidence === 'proven')).toEqual([]);
  });

  it.each([
    ['string', 'x: string', '(() => void) & Record<string, string>', 'lib.f.x'],
    ['number', '0: string', '{ (): void; [k: number]: string }', 'lib.f[0]'],
    ['pattern', '"data-id": string', '{ (): void; [k: `data-${string}`]: string }', 'lib.f["data-id"]'],
  ])('asks for review when a %s index signature takes over a property', async (_, before, after, read) => {
    const result = await compatible(
      `export declare const f: { (): void; ${before} };`,
      `export declare const f: ${after};`,
      `${lib} lib.f(); const s: string = ${read};`,
    );
    expect(result).toEqual([expect.objectContaining({ kind: 'export-removed', confidence: 'heuristic' })]);
  });

  it.each([
    ['every function has', '{ (): void; name: string }', 'const f: { (): void };', 'lib.f.name'],
    ['a class keeps as a static', '{ (): object; new(): object; x: string }', 'class f { static x: string; }', 'lib.f.x'],
    ['an object keeps', '{ (): void; x: string }', 'const f: { readonly x: string };', 'lib.f.x'],
  ])('asks for review of a property that %s', async (_, before, after, read) => {
    const result = await compatible(`export declare const f: ${before};`, `export declare ${after}`, `${lib} const s: string = ${read};`);
    expect(result).toContainEqual(expect.objectContaining({ kind: 'export-removed', confidence: 'heuristic' }));
    expect(result.filter((c) => c.severity === 'major' && c.confidence === 'proven')).toEqual([]);
  });

  it('proves the removal of a property when only a type keeps the name', async () => {
    const result = await oneBreak(
      'export declare function f(): void; export declare namespace f { const x: string; }',
      'export interface f { x: string }',
      `${lib} lib.f.x;`,
    );
    expect(result).toContainEqual(expect.objectContaining({ symbolPath: 'f.x', confidence: 'proven' }));
  });

  it('proves the removal of a type that shares its name with an open constant', async () => {
    const value = 'export declare const f: { (): void; [k: string]: unknown };';
    expect(await oneBreak(`export interface f { id: number } ${value}`, value, `${lib} const x: lib.f = { id: 1 };`))
      .toContainEqual(expect.objectContaining({ kind: 'export-removed', symbolPath: 'f', confidence: 'proven' }));
  });

  it('reads what a consumer calls on an export with a quoted name', async () => {
    const tools = (self: string) => `declare const tools: { run(${self}): void }; export { tools as "a.b" };`;
    expect(await oneBreak(tools(''), tools('this: { x: number }'), `${lib} lib['a.b'].run();`))
      .toEqual([expect.objectContaining({ symbolPath: '"a.b"', severity: 'major', confidence: 'proven' })]);
  });

  describe('with a dependency that resolves on one side only', () => {
    const dep = {
      'node_modules/dep/package.json': JSON.stringify({ name: 'dep', types: './index.d.ts' }),
      'node_modules/dep/index.d.ts': "export declare const x: string; export interface Dep { x: string } export declare function f(): void; export declare namespace f { const y: string; } declare const d: string; export default d;",
    };
    const keep = 'export declare const keep: string;';

    it.each([
      ['an imported namespace', { 'index.d.ts': `import * as z from 'dep'; export { z }; ${keep}` }, ['z']],
      ['an imported name', { 'index.d.ts': `import { x as y } from 'dep'; export { y as z }; ${keep}` }, ['z']],
      ['a default import', { 'index.d.ts': `import d from 'dep'; export { d as z }; ${keep}` }, ['z']],
      ['a star in a nested module', { 'index.d.ts': `export * as m from './m.js'; ${keep}`, 'm.d.ts': `export * from 'dep'; ${keep}` }, ['m.x', 'm.Dep', 'm.f', 'm.f.y']],
      ['a name in a nested module', { 'index.d.ts': `export * as m from './m.js'; ${keep}`, 'm.d.ts': `export { x } from 'dep'; ${keep}` }, ['m.x']],
      ['a name in an imported module', { 'index.d.ts': `import * as m from './m.js'; export { m }; ${keep}`, 'm.d.ts': `export { x } from 'dep'; ${keep}` }, ['m.x']],
      ['a quoted name with members', { 'index.d.ts': `export { f as "a b" } from 'dep'; ${keep}` }, ['"a b"', '"a b".y']],
      ['a callable constant', { 'index.d.ts': `import type { Dep } from 'dep'; export declare const c: { (): void; own: string } & Dep; ${keep}` }, ['c.own', 'c']],
    ])('asks for review of %s', async (_, files, removed) => {
      const result = await changes({ ...files, ...dep }, files as Record<string, string>);
      expect(result.map((c) => c.symbolPath).sort()).toEqual([...removed].sort());
      expect(new Set(result.map((c) => c.confidence))).toEqual(new Set(['heuristic']));
    });

    it('still proves a removal the dependency cannot explain', async () => {
      const callable = (x: string) => ({ 'index.d.ts': `import './gone.js'; export declare const c: { (): void; ${x} };` });
      expect(await changes(callable('own: string'), callable('')))
        .toEqual([expect.objectContaining({ symbolPath: 'c.own', confidence: 'proven' })]);
      const files = (x: string) => ({ 'index.d.ts': `export * as m from './m.js'; ${keep}`, 'm.d.ts': `export { x } from 'dep'; ${x}` });
      expect(await changes({ ...files('export declare const own: string;'), ...dep }, { ...files(''), ...dep }))
        .toEqual([expect.objectContaining({ kind: 'export-removed', symbolPath: 'm.own', confidence: 'proven' })]);
      const root = (x: string) => ({ 'index.d.ts': `export * as m from './m.js'; ${keep} ${x}`, 'm.d.ts': "export { x } from 'dep';" });
      expect(await changes(root('export declare const x: string;'), root('')))
        .toEqual([expect.objectContaining({ kind: 'export-removed', symbolPath: 'x', confidence: 'proven' })]);
    });

    it('proves a removal in a module that does not use the dependency', async () => {
      const files = (x: string) => ({ 'index.d.ts': `import type { Dep } from 'dep'; export * as m from './m.js'; export declare const d: Dep;`, 'm.d.ts': `import './gone.js'; ${keep} ${x}` });
      expect(await changes(files('export declare const own: string;'), files('')))
        .toEqual([expect.objectContaining({ kind: 'export-removed', symbolPath: 'm.own', confidence: 'proven' })]);
    });

    it('proves a removal when only a dependency has something missing', async () => {
      const files = (x: string) => ({
        ...dep, 'node_modules/dep/index.d.ts': "import type { Gone } from 'gone'; export interface Dep { gone: Gone }",
        'index.d.ts': `import type { Dep } from 'dep'; export declare const c: { (dep: Dep): void; ${x} };`,
      });
      expect(await changes(files('own: string'), files('')))
        .toEqual([expect.objectContaining({ symbolPath: 'c.own', confidence: 'proven' })]);
    });

    it('proves a removal next to a dependency that never resolved', async () => {
      const files = (x: string) => ({ 'index.d.ts': `export * as m from './m.js'; ${keep}`, 'm.d.ts': `import type { Dep } from 'dep'; export { x } from 'dep'; export declare const d: Dep; ${x}` });
      expect(await changes(files('export declare const own: string;'), files('')))
        .toEqual([expect.objectContaining({ kind: 'export-removed', symbolPath: 'm.own', confidence: 'proven' })]);
    });

    it('asks for review of a name that is exported in a form it does not read', async () => {
      const release = (y: string) => `declare namespace inner { const y: string; } export declare namespace api { ${y} const z: string; }`;
      expect(await changes(release('const y: string;'), release('export import y = inner.y;')))
        .toEqual([expect.objectContaining({ symbolPath: 'api.y', confidence: 'heuristic' })]);
    });

    it('reports a name that resolves again as added', async () => {
      const files = { 'index.d.ts': `export { x } from 'dep'; ${keep}` };
      expect(await changes(files, { ...files, ...dep })).toEqual([expect.objectContaining({ kind: 'export-added', symbolPath: 'x', severity: 'minor' })]);
    });

    it('still proves a type change that names an unresolved export', async () => {
      const files = (x: string) => ({ 'index.d.ts': `import type { Dep } from 'dep'; export { Dep }; export interface Api { read(): ${x}; }` });
      expect(await changes(files('Promise<Dep>'), files('Dep[]')))
        .toContainEqual(expect.objectContaining({ kind: 'return-type-changed', severity: 'major', confidence: 'proven' }));
    });

    it('cannot compare a package of unresolved names', async () => {
      expect(describeUnusableSnapshot(await snapshot("export { x } from 'dep';"))).toMatch('opaque');
    });

    it('reads an ambient module next to an unresolved name', async () => {
      const release = (x: string) => ({ 'index.d.ts': `export { y } from 'dep'; declare module 'pkg' { export const x: ${x}; }` });
      expect(await changes(release('string'), release('number')))
        .toContainEqual(expect.objectContaining({ symbolPath: 'x', severity: 'major' }));
    });

    it('still finds a name behind a star of its own', async () => {
      const files = { 'index.d.ts': `export * from './m.js'; ${keep}`, 'm.d.ts': "export * as z from 'dep';" };
      expect(await changes({ ...files, 'm.d.ts': "export * as z from './inner.js';", 'inner.d.ts': 'export declare const x: string;' }, files))
        .toEqual([expect.objectContaining({ symbolPath: 'z', confidence: 'heuristic' })]);
    });

    it.each([
      ['a name renamed on the way', { 'api.d.ts': 'export declare const foo: string;' },
        { 'api.d.ts': "export { x as foo } from './inner.js';", 'inner.d.ts': "export { x } from 'dep';" }, 'api.foo'],
      ['a default assignment', { 'api.d.ts': 'declare const d: string; export default d;' }, { 'api.d.ts': "import d from 'dep'; export default d;" }, 'api.default'],
      ['a declared namespace', { 'index.d.ts': `import * as x from './api.js'; export declare namespace api { export { x }; } ${keep}`, 'api.d.ts': 'export declare const x: string;' },
        { 'index.d.ts': `import * as x from 'dep'; export declare namespace api { export { x }; } ${keep}` }, 'api.x'],
      ['an import that is exported again', { 'index.d.ts': `import * as api from './api.js'; export { api }; ${keep}`, 'api.d.ts': 'export declare const x: string;' },
        { 'index.d.ts': `import * as api from 'dep'; export { api }; ${keep}` }, 'api'],
      ['a star behind a star', { 'api.d.ts': 'export declare const x: string;' },
        { 'api.d.ts': "export * from './a.js';", 'a.d.ts': "export * from './api.js'; export * from './b.js';", 'b.d.ts': "export * from 'dep';" }, 'api.x'],
      ['a function with members', { 'index.d.ts': `export declare function api(): void; export declare namespace api { const x: string; } ${keep}` },
        { 'index.d.ts': `export { api } from 'dep'; ${keep}` }, 'api.x'],
      ['a type and a value inside a function', { 'index.d.ts': `export declare function api(): void; export declare namespace api { interface X { x: string } const X: X; } ${keep}` },
        { 'index.d.ts': `import { X } from 'dep'; export declare function api(): void; export declare namespace api { export { X }; } ${keep}` }, 'api.typeof X'],
      ['a type and a value', { 'index.d.ts': `export interface Api { x: string } export declare const Api: Api; ${keep}` },
        { 'index.d.ts': `export { Api } from 'dep'; ${keep}` }, 'typeof Api'],
      ['a type in another file', { 'index.d.ts': `import type { Api } from './inner.js'; export declare const api: Api; ${keep}`, 'inner.d.ts': 'export interface Api { (): void; x: string }' },
        { 'index.d.ts': `import type { Api } from './inner.js'; export declare const api: Api; ${keep}`, 'inner.d.ts': "import type { Dep } from 'dep'; export interface Api extends Dep { (): void }" }, 'api.x'],
      ['a type named with import()', { 'index.d.ts': `export declare const api: import('./inner.js').Api; ${keep}`, 'inner.d.ts': 'export interface Api { (): void; x: string }' },
        { 'index.d.ts': `export declare const api: import('./inner.js').Api; ${keep}`, 'inner.d.ts': "import type { Dep } from 'dep'; export interface Api extends Dep { (): void }" }, 'api.x'],
      ['a base interface', { 'index.d.ts': `interface Api { (): void; x: string } export declare const api: Api; ${keep} export {};` },
        { 'index.d.ts': `import type { Dep } from 'dep'; interface Api extends Dep { (): void } export declare const api: Api; ${keep} export {};` }, 'api.x'],
      ['a key list', { 'index.d.ts': `export declare const api: (() => void) & Record<'x', string>; ${keep}` },
        { 'index.d.ts': `import type { Dep } from 'dep'; export declare const api: (() => void) & Record<keyof Dep, string>; ${keep}` }, 'api.x'],
    ])('asks for review when %s leads there', async (_, before, after, symbolPath) => {
      const index = { 'index.d.ts': `export * as api from './api.js'; ${keep}` };
      const result = await changes({ ...index, ...before } as Record<string, string>, { ...index, ...after } as Record<string, string>);
      expect(result).toContainEqual(expect.objectContaining({ kind: 'export-removed', symbolPath }));
      expect(result.filter((c) => c.severity === 'major' && c.confidence === 'proven')).toEqual([]);
    });

    it('asks for review when the package moves its own code there', async () => {
      const own = { 'inner.d.ts': 'export declare const x: string;' };
      expect(await changes({ 'index.d.ts': `export * as api from './inner.js'; ${keep}`, ...own }, { 'index.d.ts': `export * as api from 'dep'; ${keep}`, ...own }))
        .toEqual([expect.objectContaining({ symbolPath: 'api', confidence: 'heuristic' })]);
    });
  });

  it('asks for review when a module moves to a dependency', async () => {
    const release = (from: string) => ({
      'index.d.ts': `export * as api from '${from}'; export declare const keep: string;`,
      'inner.d.ts': 'export declare const x: string;',
      'node_modules/dep/package.json': JSON.stringify({ name: 'dep', types: './index.d.ts' }),
      'node_modules/dep/index.d.ts': 'export declare const x: string;',
    });
    expect(await changes(release('./inner.js'), release('dep')))
      .toEqual([expect.objectContaining({ kind: 'export-removed', symbolPath: 'api', confidence: 'heuristic' })]);
    expect(await changes(release('dep'), release('./inner.js'))).toEqual([]);
    expect(await changes(release('dep'), release('dep'))).toEqual([]);
  });

  it('asks for review when the dependency behind a dotted name does not resolve', async () => {
    const release = (installed: boolean) => ({
      'index.d.ts': "export { x as \"a.b\" } from 'dep'; export declare const keep: string;",
      ...(installed ? {
        'node_modules/dep/package.json': JSON.stringify({ name: 'dep', types: './index.d.ts' }),
        'node_modules/dep/index.d.ts': 'export declare const x: string;',
      } : {}),
    });
    expect(await changes(release(true), release(false)))
      .toEqual([expect.objectContaining({ symbolPath: '"a.b"', confidence: 'heuristic' })]);
  });

  it('leaves a generic argument list alone', async () => {
    const f = (list: string, y: string) => `export declare function f<T extends unknown[]>(...seed: T): { send(...x: ${list}): void; ${y} };`;
    for (const after of [f('T', 'y: string'), f('T | []', '')]) {
      const result = await compatible(f('T', ''), after, `${lib} lib.f('a', 1).send('a', 1);`);
      expect(result.filter((c) => c.severity === 'major')).toEqual([]);
    }
  });

  it('accepts a rest parameter that is no longer readonly', async () => {
    const f = (list: string) => `export declare function f(): { send(...x: ${list}): void };`;
    expect(await compatible(f('readonly string[]'), f('string[]'), `${lib} const a: readonly string[] = ['a']; lib.f().send(...a);`)).toEqual([]);
    expect(await compatible(f('readonly [string, number]'), f('[string, number]'), `${lib} lib.f().send('a', 1);`)).toEqual([]);
    expect(await compatible(f('readonly [string] | readonly [string, number]'), f('[string] | [string, number]'), `${lib} lib.f().send('a', 1);`)).toEqual([]);
  });

  it.each([
    ['a name with a dot', '', "'x.y'", 'f."x.y"'],
    ['a type of the same name', 'export interface f {}', 'x', 'f.x'],
    ['an owner whose name reads like a value half', '', 'x', '"typeof f".x', (f: string) => `declare ${f} export { f as "typeof f" };`],
    ['an owner inside a merged namespace', '', 'x', 'api.f.x',
      (f: string) => `export declare function api(): void; export declare namespace api { interface f {} ${f} }`],
  ])('asks for review when a property with %s moves to a dependency', async (_, type, key, symbolPath, wrap = (f: string) => `export declare ${f}`) => {
    const release = (index: string) => ({
      'index.d.ts': `${index} ${type}`,
      'node_modules/dep/package.json': JSON.stringify({ name: 'dep', types: './index.d.ts' }),
      'node_modules/dep/index.d.ts': `export interface Dep { ${key}: string }`,
    });
    expect(await changes(
      release(wrap(`const f: { (): void; ${key}: string };`)),
      release(`import type { Dep } from 'dep'; ${wrap('const f: (() => void) & Dep;')}`),
    )).toEqual([expect.objectContaining({ kind: 'export-removed', symbolPath, confidence: 'heuristic' })]);
    const dependent = release(`import type { Dep } from 'dep'; ${wrap('const f: (() => void) & Dep;')}`);
    expect(await changes(dependent, release(wrap(`const f: { (): void; ${key}: string };`)))).toEqual([]);
    const { 'node_modules/dep/index.d.ts': _dts, 'node_modules/dep/package.json': _json, ...uninstalled } = dependent;
    expect((await changes(dependent, uninstalled)).filter((c) => c.symbolPath.endsWith(key))).toEqual([]);
  });

  it('finds a module listed inside a namespace that is merged with a value', async () => {
    const release = (merged: string, x: string) => ({
      'index.d.ts': `import * as b from './b.js'; export declare function f(): void; ${merged} export * as z from './b.js';`,
      'b.d.ts': `export * as self from './b.js'; ${x}`,
    });
    expect(await changes(release('', 'export declare const x: string;'), release('export declare namespace f { export { b }; }', '')))
      .toContainEqual(expect.objectContaining({ kind: 'export-removed', symbolPath: 'z.x', confidence: 'proven' }));
  });

  it('finds an inherited member its class now declares as a computed name', async () => {
    const result = await compatible(
      `declare class A { 'x-id': string } export declare class C extends A {} export {};`,
      `export declare class C { ['x-id']: string }`,
      `${lib} new lib.C()['x-id'].toUpperCase();`,
    );
    expect(result.filter((c) => c.confidence === 'proven' && c.severity === 'major')).toEqual([]);
  });

  it.each([
    [`'a"b'`, `'a"b'`],
    [`"a'b"`, `['a\\'b']`],
  ])('finds an inherited member whose name needs escaping: %s', async (before, after) => {
    const result = await compatible(
      `declare class A { ${before}: string } export declare class C extends A {} export {};`,
      `export declare class C { ${after}: string }`,
      `${lib} new lib.C()[${before}].toUpperCase();`,
    );
    expect(result.filter((c) => c.confidence === 'proven' && c.severity === 'major')).toEqual([]);
  });

  it.each([
    ['reports a removal from', ['x', 'y'], ['v', 'v'], ['x'], {}],
    ['ignores the file behind a condition after', ['x', 'x'], ['x', 'y'], [], {}],
    ['falls back to require before', ['x', 'y'], ['v', 'v'], ['x'], { browser: './node.js', require: './shared.js' }, true],
    ['reads a condition of its own without', ['v', 'v'], ['x', 'y'], ['x'], { browser: './node.js' }, true],
    ['reads a types condition that names a script as', ['v', 'v'], ['x', 'y'], ['x'], { types: './node.js' }],
    ['reads a versioned types condition that names a script as', ['v', 'v'], ['x', 'y'], ['x'], { 'types@>=5': './node.js', types: './missing.d.ts' }],
  ])('%s the first exports condition that applies', async (_, shared, node, removed, leading, only = false) => {
    const release = (i: number) => {
      const dir = write({
        'package.json': JSON.stringify({ name: 'pkg', type: 'module',
          exports: { ...(Object.keys(leading).length ? leading : { types: './missing.d.ts' }), ...(only ? {} : { require: './shared.js', default: './shared.js', node: './node.js' }) } }),
        'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, module: 'ESNext', moduleResolution: 'bundler' }, include: ['**/*.d.ts'] }),
        'shared.d.ts': `export declare const ${shared[i]}: string;`,
        'node.d.ts': `export declare const ${node[i]}: string;`,
      });
      return { projectPath: dir, tmpDir: dir };
    };
    vi.spyOn(npm, 'resolveNpmSpec').mockReturnValueOnce(release(0)).mockReturnValueOnce(release(1));
    const result = await compare({ oldSource: { type: 'npm', spec: 'pkg@1.0.0' }, newSource: { type: 'npm', spec: 'pkg@1.0.1' } });
    expect(result.changes.filter((c) => c.kind === 'export-removed').map((c) => c.symbolPath)).toEqual(removed);
  });
});
