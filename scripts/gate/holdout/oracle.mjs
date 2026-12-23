// Run separately from the analyzer. Pass a fresh directory to install each
// version in isolation, or reuse an existing directory with its npm locks.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { expandedInputs } from './expanded.mjs';
import { inputs } from '../benchmark.mjs';
import { pool } from '../run.mjs';

const exec = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const [workspace, out, mode] = process.argv.slice(2);
const third = mode === '--third' || mode === '--third-expanded';
const root = mode === '--fourth' ? path.join(here, '../fourth') : third ? path.join(here, '../third') : here;
if (mode && mode !== '--expanded' && !third && mode !== '--fourth') throw Error('Unexpected oracle mode');
const { pairs, sha256 } = mode === '--expanded' || mode === '--third-expanded' ? expandedInputs(root) : inputs(root);
if (!workspace || !out) throw Error('Supply an isolated workspace directory and a candidate result path');
const deps = { typescript: '5.9.3', '@types/node': '26.6.12' };
const specs = new Map();
for (const pair of pairs) {
  for (const version of [pair.old, pair.nw]) {
    const key = pair.pkg + '@' + version;
    if (!specs.has(key)) specs.set(key, { pkg: pair.pkg, version, files: new Set() });
    for (const file of pair.consumers) specs.get(key).files.add(file);
  }
}
const observations = {};
await pool([...specs], 5, async ([key, { pkg, version, files }]) => {
  const cwd = path.resolve(workspace, key.replaceAll('/', '_'));
  fs.mkdirSync(cwd, { recursive: true });
  const manifest = { name: 'gate-oracle', private: true, type: 'module', dependencies: { [pkg]: version, ...deps } };
  const lock = path.join(cwd, 'package-lock.json');
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify(manifest));
  if (!fs.existsSync(lock) || !fs.existsSync(path.join(cwd, 'node_modules'))) {
    await exec('npm', [fs.existsSync(lock) ? 'ci' : 'install', '--ignore-scripts', '--no-audit', '--no-fund'],
      { cwd, timeout: 300000 });
  }
  for (const [name, ver] of Object.entries(manifest.dependencies)) {
    const installed = JSON.parse(fs.readFileSync(path.join(cwd, 'node_modules', name, 'package.json')));
    if (installed.version !== ver) throw Error('Wrong version of ' + name + ' for ' + key);
  }
  const errors = {};
  for (const file of files) {
    fs.copyFileSync(path.join(root, 'consumers', file), path.join(cwd, 'consumer.ts'));
    const args = ['node_modules/typescript/bin/tsc', '--strict', '--noEmit', '--pretty', 'false',
      '--module', 'nodenext', '--moduleResolution', 'nodenext', '--target', 'es2022', 'consumer.ts'];
    let diagnostics = [];
    try {
      await exec(process.execPath, args, { cwd, timeout: 180000, maxBuffer: 8 * 1024 * 1024 });
    } catch (e) {
      diagnostics = e.stdout?.split(/\r?\n/).filter(line => /error TS\d+:/.test(line)) ?? [];
      if (![1, 2].includes(e.code) || !diagnostics.length ||
          diagnostics.some(line => !/^(consumer\.ts\(|node_modules\/)/.test(line))) throw e;
    }
    errors[file] = { consumer: diagnostics.filter(d => d.startsWith('consumer.ts('))
        .map(d => d.replaceAll(fs.realpathSync(cwd), '<workspace>').replaceAll(cwd, '<workspace>')),
      library: diagnostics.filter(d => d.startsWith('node_modules/')).length };
  }
  observations[key] = { errors, lock: createHash('sha256').update(fs.readFileSync(lock)).digest('hex') };
  console.log(key, JSON.stringify(errors));
});
const cases = {};
const invalid = [];
for (const { key, pkg, old, nw, consumers } of pairs) {
  const before = observations[pkg + '@' + old].errors;
  const after = observations[pkg + '@' + nw].errors;
  // Reject broken controls. Comparing message text from two failing programs
  // would mistake a changed diagnostic for a newly broken consumer.
  if (consumers.some(file => before[file].consumer.length)) invalid.push(key);
  const diagnostics = consumers.flatMap(file => after[file].consumer.map(message => ({ file, message })));
  cases[key] = { broken: diagnostics.length > 0, diagnostics };
}
fs.writeFileSync(out, JSON.stringify({ sha256, cases, invalid, observations }, null, 2) + '\n');
if (invalid.length) throw Error('Old consumers must compile cleanly: ' + invalid.join(', '));
