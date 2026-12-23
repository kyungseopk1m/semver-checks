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

function surface(values: string, name = 'info', overload = '') {
  return snapshot(`
    export {};
    interface Info { source: ${values} }
    interface Handler { (error: unknown, ${name}: Info): void; ${overload} }
    interface Options<T> { extra?: T; onFailure?: Handler }
    export declare const listen: <T = unknown>(options?: Options<T>) => void;
  `);
}

it('tracks a newly possible callback value through unchanged private aliases by position', async () => {
  const before = await surface("'a' | 'b'");
  const after = await surface("'b' | 'c' | 'a'", 'detail');
  expect(diff(before, after).changes).toContainEqual(expect.objectContaining({
    symbolPath: 'listen.options.onFailure.arg1.source', kind: 'param-type-changed',
    severity: 'major', confidence: 'proven',
  }));
  expect(diff(after, before).changes).toEqual([]);
});

it('leaves open types, ambiguous overloads and missing evidence unproven', async () => {
  const before = await surface("'a'");
  for (const after of [await surface('string'), await surface("'a' | 'b'", 'info', '(n: number): void;')]) {
    expect(diff(before, after).changes).toEqual([]);
  }
  const legacy = JSON.parse(JSON.stringify(before, (key, value) => key === 'callbackReads' ? undefined : value));
  expect(diff(legacy, await surface("'a' | 'b'")).changes).toEqual([]);
});

it('keeps private lookup order from changing unrelated heritage text', async () => {
  const api = (choice: string) => snapshot(`
    export {};
    interface Options { hint: ${choice} }
    export declare function configure(options: Options): void;
    interface Base { first: string; second: number; third: boolean }
    export interface View extends Omit<Base, 'first' | 'second'> {}
  `);
  const before = await api("'first'");
  const after = await api("'second'");
  expect(diff(before, after).changes).toEqual([]);
});

it('tracks a callback property on a declared function and ignores optional payload fields', async () => {
  const api = (value: string) => snapshot(`
    export {};
    type Options = { report: (info: { status: ${value}; hint?: ${value} }) => void };
    export declare function run(options: Options): void;
  `);
  const changes = diff(await api("'ok'"), await api("'ok' | 'skip'")).changes;
  expect(changes.map(c => c.symbolPath)).toEqual(['run.options.report.arg0.status']);
});
