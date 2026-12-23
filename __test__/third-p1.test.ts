import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { compare, diff, extract } from '../src/index.js';
import * as npm from '../src/resolve/npm-resolver.js';

const dirs: string[] = [];
function layout(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'semver-checks-contract-'));
  dirs.push(dir);
  const config = {
    compilerOptions: { module: 'ESNext', target: 'ES2022', moduleResolution: 'bundler', strict: true, skipLibCheck: true },
    include: ['**/*.ts', '**/*.d.mts', '**/*.d.cts'],
  };
  for (const [name, text] of Object.entries({ 'tsconfig.json': JSON.stringify(config), ...files })) {
    const dest = path.join(dir, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, text);
  }
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});


const surface = (text: string) => extract({ projectPath: layout({ 'index.d.ts': 'export {};\n' + text }) });
const npmPair = (entry?: string) => compare({
  oldSource: { type: 'npm', spec: 'outer@1.0.0' },
  newSource: { type: 'npm', spec: 'outer@1.1.0' }, entry,
});

function pack(files: Record<string, string>) {
  const tmpDir = layout({});
  const projectPath = path.join(tmpDir, 'package');
  fs.mkdirSync(projectPath);
  fs.copyFileSync(path.join(tmpDir, 'tsconfig.json'), path.join(projectPath, 'tsconfig.json'));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(projectPath, name), text);
  return { projectPath, tmpDir };
}

it('resolves an exact re-export dependency with its own subpath for each release', async () => {
  const fetch = vi.spyOn(npm, 'resolveNpmSpec').mockImplementation(spec => {
    const version = spec.split('@')[1];
    if (spec.startsWith('outer@')) return pack({
      'package.json': JSON.stringify({ types: './index.d.ts', dependencies: { inner: version } }),
      'index.d.ts': "export * from 'inner/api';",
    });
    return pack({
      'package.json': JSON.stringify({ exports: { './api': { types: './api.d.ts' } } }),
      'api.d.ts': version === '1.0.0' ? 'export interface Options { flag?: boolean }' : 'export interface Options {}',
    });
  });
  const result = await npmPair();
  expect(fetch.mock.calls.map(([spec]) => spec)).toEqual(expect.arrayContaining(['inner@1.0.0', 'inner@1.1.0']));
  expect(result.changes).toContainEqual(expect.objectContaining({ symbolPath: 'Options.flag', confidence: 'proven' }));
});

it('proves an inherited optional number can now return a list through a private base', async () => {
  const api = (t: string) => surface(`
    interface Settings<T> { retries?: T }
    export interface Config extends Settings<${t}> {}
  `);
  expect(diff(await api('number'), await api('number | Array<{ count: number }>')).changes)
    .toContainEqual(expect.objectContaining({ kind: 'property-type-changed', symbolPath: 'Config.retries', confidence: 'proven' }));
});

it('proves a nested alias introduces callback and array results into a numeric read', async () => {
  const api = (value: string) => surface(`
    interface Context { id: string }
    type Flexible<T> = T | readonly T[] | ((context: Context) => T);
    export interface Grid { width: ${value} }
  `);
  expect(diff(await api('number'), await api('Flexible<number>')).changes)
    .toContainEqual(expect.objectContaining({ symbolPath: 'Grid.width', confidence: 'proven' }));
});

it('reports a new explicit receiver on an exported nested method', async () => {
  const api = (receiver: string) => surface(`
    interface Scale { bounds: number[] }
    export declare const tools: { fmt: { tick(${receiver}n: number): string } };
  `);
  const old = await api('');
  const next = await api('this: Scale, ');
  expect(diff(old, next).changes).toContainEqual(expect.objectContaining({
    symbolPath: 'tools', kind: 'variable-type-changed', confidence: 'proven',
  }));
  expect(diff(next, old).changes.some(c => c.confidence === 'proven')).toBe(false);
});

it('tracks the loss of a nested optional value on a closed constant', async () => {
  const api = (field: string) => surface(`export declare const versions: { core: string; ${field} };`);
  expect(diff(await api('jpeg?: string'), await api('')).changes)
    .toContainEqual(expect.objectContaining({ symbolPath: 'versions', confidence: 'proven' }));
});

function releases(newFiles: Record<string, string> = {}) {
  const common = { 'index.d.ts': 'export declare const n: number;', 'index.mjs': 'export const n = 1;' };
  vi.spyOn(npm, 'resolveNpmSpec')
    .mockReturnValueOnce(pack({ ...common, 'package.json': JSON.stringify({ types: './index.d.ts' }) }))
    .mockReturnValueOnce(pack({ ...common, 'package.json': JSON.stringify({
      types: './index.d.ts', exports: { '.': { import: './index.mjs', require: './index.cjs' } },
    }), ...newFiles }));
}

it('detects a root hidden from NodeNext despite the existing types file', async () => {
  releases();
  expect((await npmPair()).changes).toContainEqual(expect.objectContaining({
    symbolPath: '.', kind: 'entrypoint-removed', confidence: 'proven',
  }));
});

it('honors adjacent .d.mts substitution and explicit entry overrides', async () => {
  releases({ 'index.d.mts': 'export declare const n: number;' });
  expect((await npmPair()).summary.majorProven).toBe(0);
  releases();
  expect((await npmPair('index.d.ts')).summary.majorProven).toBe(0);
});

it('does not fetch ranged dependencies or unrelated imports', async () => {
  const fetch = vi.spyOn(npm, 'resolveNpmSpec').mockImplementation(() => pack({
    'package.json': JSON.stringify({ types: './index.d.ts', dependencies: { other: '^1.0.0', helper: '2.0.0' } }),
    'index.d.ts': "import type { Hidden } from 'helper'; export * from 'other'; export interface Token { name: string }",
  }));
  expect((await npmPair()).summary.majorProven).toBe(0);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('does not infer a broken read from a compatible nested receiver or a string index', async () => {
  const api = (receiver: string, field: string) => surface(`
    interface HasId { id: string }
    export declare const tools: { fmt: { id: string; tick(${receiver}n: number): string } };
    export declare const dict: { [name: string]: string | undefined; ${field} };
  `);
  const result = diff(await api('', 'key?: string'), await api('this: HasId, ', ''));
  expect(result.changes.filter(c => c.confidence === 'proven')).toEqual([]);
});

it('resolves an unchanged alias and ignores narrowed or unknown inherited reads', async () => {
  const api = (value: string) => surface(`
    type Retry = ${value};
    interface Base { retries?: Retry }
    export interface Config extends Base {}
  `);
  const number = await api('number');
  const wider = await api('number | readonly number[]');
  expect(diff(number, wider).changes).toContainEqual(expect.objectContaining({
    symbolPath: 'Config.retries', confidence: 'proven',
  }));
  expect(diff(wider, number).changes).toEqual([]);
  expect(diff(await api('unknown'), wider).changes).toEqual([]);
});

it('follows a second pinned declaration re-export and cleans up dependency failures', async () => {
  const roots: string[] = [];
  const fetch = vi.spyOn(npm, 'resolveNpmSpec').mockImplementation(spec => {
    if (spec === '@scope/base@2.0.0') throw Error('fixture download failed');
    const inner = spec === 'inner@1.0.0';
    const pkg = pack({
      'package.json': JSON.stringify({ types: './index.d.ts',
        dependencies: inner ? { '@scope/base': '2.0.0' } : { inner: '1.0.0' } }),
      'index.d.ts': inner ? "export * from '@scope/base';" : "export * from 'inner';",
    });
    roots.push(pkg.tmpDir);
    return pkg;
  });
  await expect(npmPair()).rejects.toThrow('fixture download failed');
  expect(fetch).toHaveBeenCalledWith('@scope/base@2.0.0');
  expect(roots.every(root => !fs.existsSync(root))).toBe(true);
});

it('identifies all missing optional keys, including non-string values', async () => {
  const api = (field: string) => surface(`export declare const state: { id: string; ${field} };`);
  const result = diff(await api('count?: number; name?: string'), await api(''));
  expect(result.changes[0]).toMatchObject({ symbolPath: 'state', confidence: 'proven' });
  expect(result.changes[0].message).toContain('state.count');
  expect(result.changes[0].message).toContain('state.name');
});

describe('release compatibility checks', () => {
  it('keeps primitive inference loss visible to review even when more inputs are accepted', async () => {
    const api = (bound: string) => surface(`
      export declare function wrap<T${bound}>(v: T): { v: T };
      export interface Box { wrap<T${bound}>(v: T): { v: T } }
    `);
    const old = await api(' extends string');
    for (const bound of ['', ' extends unknown', ' extends any']) {
      const result = diff(old, await api(bound));
      for (const name of ['wrap', 'Box.wrap']) {
        expect(result.changes).toContainEqual(expect.objectContaining({
          symbolPath: name, kind: 'generic-constraint-changed', severity: 'major', confidence: 'heuristic',
        }));
      }
    }
    expect(diff(old, await api(' extends string | number')).summary.major).toBe(0);
  });

  it('preserves constraint and overload evidence with noUnusedLocals', async () => {
    const api = (bound: string, calls: string) => extract({ projectPath: layout({
      'tsconfig.json': JSON.stringify({ compilerOptions: {
        strict: true, noUnusedLocals: true, module: 'ESNext', moduleResolution: 'bundler', target: 'ES2022',
      } }),
      'index.d.ts': `export declare function numeric<T, P extends ${bound}>(p: P): T;
        export interface Reordered { ${calls} }`,
    }) });
    const first = '(key: string): string;';
    const second = '(key: string, detail?: boolean): unknown;';
    const report = diff(await api('T & number', first + second), await api('T & number & object', second + first));
    for (const name of ['numeric', 'Reordered']) {
      expect(report.changes).toContainEqual(expect.objectContaining({
        symbolPath: name, severity: 'major', confidence: 'proven',
      }));
    }
  });

  it('ignores asymmetric default base resolution but retains explicit and resolved argument changes', async () => {
    const api = (bound?: string, args = '') => extract({ projectPath: layout({
      'index.d.ts': `import { Base } from 'example'; export declare class Foo extends Base${args} {}`,
      ...(bound ? { 'node_modules/example/index.d.ts': `export declare class Base<T = ${bound}> { value: T }` } : {}),
    }) });
    const missing = await api();
    const resolved = await api('string');
    expect(diff(missing, resolved).changes).toEqual([]);
    expect(diff(resolved, missing).changes).toEqual([]);
    for (const [a, b] of [[missing, await api('string', '<number>')], [resolved, await api('number')]]) {
      expect(diff(a, b).changes).toContainEqual(expect.objectContaining({ kind: 'class-heritage-changed' }));
    }
  });

  it('allows twelve staged dependencies per side and refuses an incomplete thirteenth', async () => {
    const roots: string[] = [];
    let count = 12;
    vi.spyOn(npm, 'resolveNpmSpec').mockImplementation(spec => {
      const names = Array.from({ length: count }, (_, i) => 'dep' + i);
      const pkg = spec.startsWith('outer@') ? pack({
        'package.json': JSON.stringify({ types: './index.d.ts',
          dependencies: Object.fromEntries(names.map(n => [n, '1.0.0'])) }),
        'index.d.ts': 'export declare const own: number;\n' + names.map(n => `export * from '${n}';`).join('\n'),
      }) : pack({ 'package.json': '{}', 'index.d.ts': `export declare const ${spec.split('@')[0]}: number;` });
      roots.push(pkg.tmpDir);
      return pkg;
    });
    expect((await npmPair()).changes).toEqual([]);
    expect(roots).toHaveLength(26);
    count = 13;
    await expect(npmPair()).rejects.toThrow(/12.*dep12@1.0.0/);
    expect(roots.every(root => !fs.existsSync(root))).toBe(true);
  });
});

it('reviews lost literal inference through aliases, keys, templates and constructors', async () => {
  const api = (keep: boolean) => surface(`
    export type Key = 'a' | 'b';
    export interface Fields { a: number; b: number }
    ${['Key', 'keyof Fields', 'PropertyKey', 'string & {}', '`on${string}`'].map((bound, i) =>
      `export declare function wrap${i}<T${keep ? ' extends ' + bound : ''}>(v: T): { v: T };`).join('\n')}
    export declare class Box<T${keep ? ' extends string' : ''}> { constructor(v: T); v: T }
  `);
  const result = diff(await api(true), await api(false));
  const review = result.changes.filter(c => c.severity === 'major' && c.confidence === 'heuristic');
  expect(review.map(c => c.symbolPath).sort()).toEqual(['Box', 'wrap0', 'wrap1', 'wrap2', 'wrap3', 'wrap4']);
});

it.each(["export * from 'inner';", "export * from './forward.js';", "export { Item } from 'inner';"])(
  'keeps %s dependency losses at review when resolution becomes asymmetric', async forward => {
    vi.spyOn(npm, 'resolveNpmSpec').mockImplementation(spec => {
      if (spec === 'inner@1.0.0') return pack({
        'package.json': '{"types":"./index.d.ts"}',
        'index.d.ts': 'export interface Item { value: number } export declare const Other: number;',
      });
      const old = spec === 'outer@1.0.0';
      return pack({
        'package.json': JSON.stringify({ types: './index.d.ts', dependencies: { inner: old ? '1.0.0' : '^1.0.0' } }),
        'index.d.ts': 'export declare const own: number; ' +
          (old ? "export declare const gone: number; export * from 'inner';" : forward),
        'forward.d.ts': "export * from 'inner';",
      });
    });
    const result = await npmPair();
    expect(result.changes).toContainEqual(expect.objectContaining({ symbolPath: 'gone', confidence: 'proven' }));
    expect(result.changes).toContainEqual(expect.objectContaining({ symbolPath: 'Item', confidence: 'heuristic' }));
    const namedOnly = forward.includes('{ Item }');
    expect(result.changes).toContainEqual(expect.objectContaining({
      symbolPath: 'Other', confidence: namedOnly ? 'proven' : 'heuristic',
    }));
    expect(result.summary.majorProven).toBe(namedOnly ? 2 : 1);
  });

it('retains the dependency chain for merged namespaces and transitive re-exports', async () => {
  vi.spyOn(npm, 'resolveNpmSpec').mockImplementation(spec => {
    if (spec === '@scope/base@2.0.0') return pack({
      'package.json': '{"types":"./index.d.ts"}',
      'index.d.ts': 'export interface Item { value: number }',
    });
    if (spec === 'inner@1.0.0') return pack({
      'package.json': '{"types":"./index.d.ts","dependencies":{"@scope/base":"2.0.0"}}',
      'index.d.ts': `export * from '@scope/base';
        export declare function foo(): void;
        export declare namespace foo { const bar: number }`,
    });
    const inner = spec === 'outer@1.0.0' ? '1.0.0' : '^1.0.0';
    return pack({
      'package.json': JSON.stringify({ types: './index.d.ts', dependencies: { inner } }),
      'index.d.ts': "export declare const own: number; export * from 'inner';",
    });
  });
  const result = await npmPair();
  expect(result.changes.map(c => c.symbolPath).sort()).toEqual(['Item', 'foo', 'foo.bar']);
  expect(result.summary.majorProven).toBe(0);
});
