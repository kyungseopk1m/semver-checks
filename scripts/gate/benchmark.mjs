// Score frozen consumer verdicts. The analyzer is never used to choose an oracle label.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pool, toolFor } from './run.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export function inputs(root) {
  const text = file => fs.readFileSync(path.join(root, file), 'utf8').replaceAll('\r\n', '\n');
  const source = text('corpus.json');
  const digest = createHash('sha256').update(source);
  const pairs = [];
  const files = new Set();
  for (const [pkg, cfg] of Object.entries(JSON.parse(source).packages)) {
    for (const [old, nw] of cfg.pairs) {
      const key = pkg + '@' + old + '->' + nw;
      const consumers = [cfg.consumer, ...(cfg.probes?.[old + '->' + nw] ?? [])];
      for (const consumer of consumers) files.add(consumer);
      pairs.push({ key, pkg, old, nw, consumers });
    }
  }
  for (const file of [...files].sort()) {
    digest.update(file).update('\0').update(text(path.join('consumers', file))).update('\0');
  }
  return { pairs, sha256: digest.digest('hex') };
}

export function verify(set, lock, regression) {
  const keys = new Set(set.pairs.map(p => p.key));
  if (set.sha256 !== lock.sha256 || keys.size !== set.pairs.length ||
      keys.size !== Object.keys(lock.cases).length || (regression && keys.size !== 111)) {
    throw Error('Benchmark inputs differ from frozen corpus');
  }
  for (const key of keys) {
    const row = lock.cases[key];
    if (!regression && (!Array.isArray(row?.diagnostics) || row.broken !== Boolean(row.diagnostics.length))) {
      throw Error('Inconsistent consumer diagnostics for ' + key);
    }
    if (typeof row?.broken !== 'boolean' || (regression &&
        (typeof row.strict !== 'boolean' || typeof row.review !== 'boolean'))) {
      throw Error('Missing frozen verdict for ' + key);
    }
  }
}

export function metrics(rows, field) {
  const counts = { TP: 0, FP: 0, FN: 0, TN: 0 };
  for (const row of rows) {
    if (typeof row[field] !== 'boolean') throw Error('Unscored case ' + row.key);
    counts[(row.broken === row[field] ? 'T' : 'F') + (row[field] ? 'P' : 'N')]++;
  }
  const { TP, FP, FN, TN } = counts;
  const ratio = (n, d) => d ? n / d : null;
  return { ...counts, accuracy: ratio(TP + TN, rows.length), precision: ratio(TP, TP + FP),
    recall: ratio(TP, TP + FN), f1: ratio(2 * TP, 2 * TP + FP + FN) };
}

export function verdict(tool, expected) {
  if (tool.outcome !== 'ok') return { strict: null, review: null, changed: false };
  if (!Number.isInteger(tool.majorProven) || !Number.isInteger(tool.major) ||
      tool.majorProven < 0 || tool.majorProven > tool.major) throw Error('Invalid major counts');
  const strict = tool.majorProven > 0;
  const review = tool.major > 0;
  return { strict, review, changed: !!expected && (strict !== expected.strict || review !== expected.review) };
}

export function frozenDecisions(set, labels, mode = 'holdout') {
  const lock = JSON.parse(fs.readFileSync(path.join(here, mode, 'decisions.json')));
  if (set.pairs.length !== 60 || set.sha256 !== lock.sha256 || Object.keys(lock.cases).length !== 60) {
    throw Error('Changed 60-pair regression inputs');
  }
  for (const { key } of set.pairs) {
    const row = lock.cases[key];
    if (!row || row.broken !== labels.cases[key]?.broken ||
        typeof row.strict !== 'boolean' || typeof row.review !== 'boolean') {
      throw Error('Changed regression target for ' + key);
    }
  }
  return lock.cases;
}

export function checkDisjoint(set, mode) {
  const known = new Set(inputs(here).pairs.map(p => p.pkg));
  if (mode === 'fourth') for (const p of inputs(path.join(here, 'third')).pairs) known.add(p.pkg);
  if (mode === 'third' || mode === 'fourth') for (const p of inputs(path.join(here, 'holdout')).pairs) known.add(p.pkg);
  if (set.pairs.some(p => known.has(p.pkg))) throw Error('Overlapping benchmark packages');
}

async function main(mode, output) {
  if (!['regression', 'holdout', 'third', 'fourth'].includes(mode)) throw Error('Unknown benchmark');
  const regression = mode === 'regression';
  const root = regression ? here : path.join(here, mode);
  const set = inputs(root);
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'verdicts.json')));
  verify(set, lock, regression);
  const expected = regression ? lock.cases : mode === 'fourth' ? undefined : frozenDecisions(set, lock, mode);
  if (!regression) checkDisjoint(set, mode);
  const rows = await pool(set.pairs, 4, async pair => {
    const label = lock.cases[pair.key];
    const tool = await toolFor(pair, true);
    const result = verdict(tool, expected?.[pair.key]);
    console.log(pair.key, tool.outcome, result.strict, result.review, result.changed ? 'CHANGED' : '');
    return { ...pair, broken: label.broken, ...result, tool };
  });
  const scored = rows.filter(row => row.tool.outcome === 'ok');
  const summary = { mode, sha256: set.sha256, pairs: rows.length, scored: scored.length,
    unanswered: rows.length - scored.length,
    strict: metrics(scored, 'strict'), review: metrics(scored, 'review') };
  console.log(JSON.stringify(summary, null, 2));
  if (output) fs.writeFileSync(output, JSON.stringify({ summary, rows }, null, 2));
  if (summary.unanswered) process.exitCode = 2;
  else if (rows.some(row => row.changed)) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(...process.argv.slice(2));
