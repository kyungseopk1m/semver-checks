import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { inputs } from '../benchmark.mjs';

export function expandedInputs(root) {
  const { pairs, sha256 } = inputs(root);
  const read = file => fs.readFileSync(path.join(root, file), 'utf8').replaceAll('\r\n', '\n');
  const source = read('additional.json');
  const additional = JSON.parse(source);
  const hash = createHash('sha256').update(sha256).update(source);
  const files = new Set(pairs.flatMap(p => p.consumers));
  for (const [key, { file, api }] of Object.entries(additional)) {
    const pair = pairs.find(p => p.key === key);
    if (!pair || !api || !/^[\w.-]+\.ts$/.test(file) || files.has(file)) {
      throw Error('Invalid additional consumer for ' + key);
    }
    files.add(file);
    pair.consumers.push(file);
    hash.update(file).update('\0').update(read('consumers/' + file)).update('\0');
  }
  return { pairs, sha256: hash.digest('hex'), additional };
}
