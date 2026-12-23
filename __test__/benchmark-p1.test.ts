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

const snapshot = (files: Record<string, string>) => extract({ projectPath: layout(files) });
const surface = (text: string) => snapshot({ 'index.d.ts': text });

describe('read compatibility', () => {
  it('proves lost index reads under an unchanged key and leaves safe or unresolved reads for review', async () => {
    const before = await surface(`
      export interface Env { [key: string]: string }
      export interface Counts { readonly [key: number]: number | undefined }
      export interface Dynamic { [key: string]: any }
      export interface ChangedKey { [key: string]: string }
    `);
    const after = await surface(`
      export interface Env { [key: string]: string | undefined }
      export interface Counts { readonly [key: number]: number }
      export interface Dynamic { [key: string]: number }
      export interface ChangedKey { [key: number]: number }
    `);
    const changes = diff(before, after).changes;
    expect(changes.find(c => c.symbolPath === 'Env')).toMatchObject({
      kind: 'index-signature-changed', severity: 'major', confidence: 'proven',
    });
    for (const name of ['Counts', 'Dynamic', 'ChangedKey']) {
      expect(changes.find(c => c.symbolPath === name)).toMatchObject({ confidence: 'heuristic' });
    }
  });

  it('tests primitive coverage in the original union, including an already covered addition', async () => {
    const api = (suffix: string) => surface(`
      export declare class Amount { private brand; toNumber(): number }
      export type Input = Amount | string | number ${suffix};
      export type Broad = {} | string ${suffix};
      export type Unsafe = any | Amount ${suffix};
    `);
    const old = await api('');
    const next = await api('| bigint');
    const result = diff(old, next);
    expect(result.changes.find(c => c.symbolPath === 'Input')).toMatchObject({
      kind: 'type-alias-changed', confidence: 'proven', message: expect.stringContaining('bigint'),
    });
    expect(result.summary.majorProven).toBe(1);
    const alias = old.entrypoints['.'].Input;
    if (alias.kind !== 'type-alias') throw Error('Expected an alias');
    delete alias.unionPrimitives;
    expect(diff(old, next).changes.find(c => c.symbolPath === 'Input')?.confidence).toBe('heuristic');
  });
});

describe('declaration bridges', () => {
  const manifest = JSON.stringify({ exports: { '.': { import: './index.mjs', require: './index.js' } } });
  const declaration = 'declare class Bus { emit(name: string): void }';

  it('tracks a type-only ESM bridge and the restoration of its constructor', async () => {
    const old = await surface(declaration + ' export { Bus }; export default Bus;');
    const unavailable = await snapshot({
      'package.json': manifest,
      'index.d.ts': declaration + ' module.exports = Bus;',
      'index.d.mts': 'import type Bus from "./index.d.ts"; export { Bus }; export default Bus;',
    });
    const restored = await snapshot({
      'package.json': manifest,
      'shared.d.ts': 'export ' + declaration,
      'index.d.ts': 'import type {Bus as B} from "./shared.js"; declare const Bus: typeof B; export = Bus;',
      'index.d.mts': 'import type {Bus as B} from "./shared.js"; declare const Bus: typeof B; export { Bus }; export default Bus;',
    });
    for (const name of ['Bus', 'default']) {
      expect(unavailable.entrypoints['.'][name]).toMatchObject({ kind: 'class', typeOnly: true });
      expect(restored.entrypoints['.'][name]).toMatchObject({ kind: 'class', valueExport: true });
    }
    expect(diff(old, unavailable).summary.majorProven).toBe(2);
    expect(diff(unavailable, restored).recommended).toBe('minor');
    expect(diff(restored, old).summary.major).toBe(0);
  });

  it('follows a standalone export assignment and compares its callable members', async () => {
    const old = await surface(declaration + ' export = Bus;');
    const next = await surface('declare class Bus {} export = Bus;');
    expect(old.entrypoints['.'].default).toMatchObject({ kind: 'class' });
    expect(diff(old, next).changes).toContainEqual(expect.objectContaining({
      kind: 'class-method-removed', symbolPath: 'default.emit', confidence: 'proven',
    }));
  });
});

describe('missing published declarations', () => {
  const manifest = JSON.stringify({ exports: { '.': { types: './index.d.ts', default: './index.js' } } });
  const make = (files: Record<string, string>) => layout({
    'package.json': manifest, 'index.js': 'export const version = 1;', ...files,
  });
  function releases(other: Record<string, string>, name = '@sample/pkg', entry?: string) {
    const old = make({ 'index.d.ts': 'export declare const version: number;' });
    const next = make(other);
    vi.spyOn(npm, 'resolveNpmSpec')
      .mockReturnValueOnce({ projectPath: old, tmpDir: old })
      .mockReturnValueOnce({ projectPath: next, tmpDir: next });
    return compare({
      oldSource: { type: 'npm', spec: '@sample/pkg@1.0.0' },
      newSource: { type: 'npm', spec: name + '@1.1.0' }, entry,
    });
  }

  it('reports a lost published root even if unrelated declarations remain', async () => {
    const report = await releases({ 'docs/config.d.ts': 'export type Config = string;' });
    expect(report.summary.majorProven).toBe(1);
    expect(report.changes[0]).toMatchObject({ kind: 'entrypoint-removed', symbolPath: '.' });
  });

  it('keeps missing local builds as extraction errors', async () => {
    await expect(compare({
      oldSource: { type: 'path', path: make({ 'index.d.ts': 'export type Id = string;' }) },
      newSource: { type: 'path', path: make({}) },
    })).rejects.toThrow('Could not find an entry');
  });

  it('does not infer a lost declaration across unrelated packages', async () => {
    await expect(releases({}, '@sample/other')).rejects.toThrow('Could not find an entry');
  });

  it('keeps bad entry overrides as errors', async () => {
    await expect(releases({}, '@sample/pkg', 'index.d.ts')).rejects.toThrow('Entry file not found');
  });

  it('rejects empty snapshots even when the declared file exists', async () => {
    await expect(releases({ 'index.d.ts': 'export {};' })).rejects.toThrow('no API symbols');
  });
});
