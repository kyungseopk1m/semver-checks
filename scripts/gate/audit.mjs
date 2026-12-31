// Re-score the same CLI observations against frozen and extended consumers.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inputs, metrics, verify, verdict } from './benchmark.mjs';
import { expandedInputs } from './holdout/expanded.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

export function match(tool, target) {
  if (tool.outcome !== 'ok') return 'unanswered';
  // The value half of a name that is also a type is listed as `typeof Name`.
  const hits = tool.changes.filter(c => c.symbolPath.replace(/^typeof /, '') === target.api && c.kind === target.kind);
  const majors = hits.filter(c => c.severity === 'major');
  if (majors.some(c => c.confidence === 'proven')) return 'proven';
  return majors.length ? 'review' : hits.length ? 'nonmajor' : 'absent';
}

export function suite(mode) {
  if (!['regression', 'holdout', 'expanded', 'third', 'third-expanded', 'fourth'].includes(mode)) throw Error('Unknown suite');
  const regression = mode === 'regression';
  const expanded = mode === 'expanded' || mode === 'third-expanded';
  const third = mode === 'third' || mode === 'third-expanded';
  const dir = regression ? root : path.join(root, mode === 'fourth' ? mode : third ? 'third' : 'holdout');
  const base = inputs(dir);
  const set = expanded ? expandedInputs(dir) : base;
  const lock = read(path.join(dir, expanded ? 'expanded-verdicts.json' : 'verdicts.json'));
  verify(set, lock, regression);
  const targets = { ...read(path.join(third || mode === 'fourth' ? dir : root, 'targets.json')), ...set.additional };
  for (const { key, consumers } of set.pairs) {
    const row = lock.cases[key];
    if (!row.broken) continue;
    const target = targets[key];
    if (!target?.api || !target.kind || !consumers.includes(target.file) ||
        (!regression && !row.diagnostics.some(d => d.file === target.file))) {
      throw Error('Missing diagnostic target for ' + key);
    }
  }
  return { base, set, lock, targets };
}

export function audit(report, mode) {
  const { base, set, lock, targets } = suite(mode);
  const observations = new Map(report.rows.map(row => [row.key, row.tool]));
  if (report.summary.sha256 !== base.sha256 || observations.size !== base.pairs.length ||
      observations.size !== report.rows.length) throw Error('Mismatched observations');
  const rows = set.pairs.map(({ key }) => {
    const tool = observations.get(key);
    if (!tool) throw Error('Missing observations for ' + key);
    const { strict, review } = verdict(tool);
    if (tool.outcome === 'ok') {
      const majors = tool.changes.filter(c => c.severity === 'major');
      if (majors.length !== tool.major || majors.filter(c => c.confidence === 'proven').length !== tool.majorProven) {
        throw Error('Inconsistent findings for ' + key);
      }
    }
    const { broken } = lock.cases[key];
    const target = broken ? targets[key] : undefined;
    return { key, broken, strict, review, target, match: target && match(tool, target) };
  });
  const scored = rows.filter(r => r.strict !== null);
  const positive = scored.filter(r => r.broken);
  const summary = {
    mode, sha256: set.sha256, scored: scored.length, unanswered: rows.length - scored.length,
    strict: metrics(scored, 'strict'), review: metrics(scored, 'review'),
    targets: positive.length, proven: positive.filter(r => r.match === 'proven').length,
    reviewed: positive.filter(r => ['review', 'proven'].includes(r.match)).length,
  };
  return { summary, rows };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , source, out] = process.argv;
  if (!source) throw Error('Supply a benchmark result and optional output path');
  const report = read(source);
  const mode = report.summary.mode;
  if (!['regression', 'holdout', 'third', 'fourth'].includes(mode)) throw Error('Unknown report mode');
  const modes = mode === 'holdout' ? ['holdout', 'expanded']
    : mode === 'third' ? ['third', 'third-expanded'] : [mode];
  const results = modes.map(mode => audit(report, mode));
  console.log(JSON.stringify(results.map(r => r.summary), null, 2));
  if (out) fs.writeFileSync(out, JSON.stringify(results, null, 2) + '\n');
  if (results.some(r => r.summary.unanswered)) process.exitCode = 2;
}
