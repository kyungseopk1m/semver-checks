import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { audit, match, suite } from './audit.mjs';
import { createHash } from 'node:crypto';
import { checkDisjoint, frozenDecisions, inputs, metrics, verify, verdict } from './benchmark.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const read = dir => JSON.parse(fs.readFileSync(path.join(dir, 'verdicts.json')));
const known = inputs(root);
const frozen = read(root);

test('freeze the original 111 pairs, consumers, labels and both gate decisions', () => {
  verify(known, frozen, true);
  assert.equal(known.pairs.length, 111);
  const rows = Object.values(frozen.cases);
  assert.equal(rows.filter(row => row.broken).length, 43);
  assert.equal(rows.filter(row => row.strict !== row.broken).length, 0);
  assert.equal(rows.filter(row => row.review).length, 54);
  assert.deepEqual(frozen.cases['@tanstack/react-store@0.7.7->0.8.0'], { broken: false, strict: false, review: true });
  assert.throws(() => verify({ ...known, sha256: 'edited' }, frozen, true));
  assert.throws(() => verify({ ...known, pairs: known.pairs.slice(1) }, frozen, true));
});

test('holdout packages are disjoint and consumer failures have evidence', () => {
  const dir = path.join(root, 'holdout');
  const sample = inputs(dir);
  const lock = read(dir);
  verify(sample, lock, false);
  assert.equal(sample.pairs.length, 60);
  const packages = new Set(known.pairs.map(p => p.pkg));
  assert.equal(new Set(sample.pairs.map(p => p.pkg)).size, 20);
  for (const p of sample.pairs) {
    assert.equal(packages.has(p.pkg), false);
    for (const d of lock.cases[p.key].diagnostics) {
      assert.ok(p.consumers.includes(d.file));
      assert.match(d.message, /error TS\d+:/);
    }
  }
});

test('a change to either gate fails regression even when totals cancel', () => {
  const result = { outcome: 'ok', major: 1, majorProven: 0 };
  assert.equal(verdict(result, { strict: true, review: true }).changed, true);
  assert.equal(verdict(result, { strict: false, review: false }).changed, true);
  assert.equal(verdict(result, { strict: false, review: true }).changed, false);
  assert.throws(() => verdict({ ...result, majorProven: 2 }));
});

test('score each cell and keep unavailable answers out of the confusion matrix', () => {
  const rows = [true, false].flatMap(broken => [true, false].map(strict => ({ broken, strict })));
  assert.deepEqual(metrics(rows, 'strict'), { TP: 1, FP: 1, TN: 1, FN: 1,
    accuracy: 0.5, precision: 0.5, recall: 0.5, f1: 0.5 });
  assert.equal(metrics([], 'strict').accuracy, null);
  assert.throws(() => metrics([verdict({ outcome: 'timeout' })], 'strict'));
});

test('only the exact public path and change kind count for a consumer', () => {
  const target = { api: 'listen.options.onError.arg1.source', kind: 'param-type-changed' };
  const hit = { symbolPath: target.api, kind: target.kind, confidence: 'proven', severity: 'major' };
  const tool = { outcome: 'ok', changes: [
    { ...hit, symbolPath: './query#' + target.api },
    { ...hit, symbolPath: target.api + 'Id' },
    { ...hit, kind: 'optional-param-added', severity: 'minor' },
    { ...hit, kind: 'return-type-changed' },
  ] };
  assert.equal(match(tool, target), 'absent');
  tool.changes.push({ ...hit, severity: 'minor' });
  assert.equal(match(tool, target), 'nonmajor');
  tool.changes.push({ ...hit, confidence: 'heuristic' });
  assert.equal(match(tool, target), 'review');
  tool.changes.push(hit);
  assert.equal(match(tool, target), 'proven');
  assert.equal(match({ ...tool, changes: tool.changes.map(c => ({ ...c, symbolPath: `typeof ${c.symbolPath}` })) }, target), 'proven');
  assert.equal(match({ outcome: 'timeout' }, target), 'unanswered');
});

function checkExpansion(baseMode, expandedMode, added, positives) {
  const original = suite(baseMode);
  const { set, lock } = suite(expandedMode);
  assert.notEqual(set.sha256, original.set.sha256);
  assert.equal(Object.keys(set.additional).length, added);
  assert.equal(set.pairs.length, 60);
  assert.equal(Object.values(lock.cases).filter(r => r.broken).length, positives);
  for (const [i, { key, consumers }] of set.pairs.entries()) {
    const base = original.set.pairs[i];
    assert.equal(key, base.key);
    assert.deepEqual(consumers, base.consumers.concat(set.additional[key]?.file ?? []));
    const diagnostics = lock.cases[key].diagnostics;
    assert.deepEqual(diagnostics.filter(d => base.consumers.includes(d.file)),
      original.lock.cases[key].diagnostics);
    for (const d of diagnostics) {
      assert.ok(consumers.includes(d.file));
      assert.match(d.message, /error TS\d+:/);
    }
  }
}

test('expanded labels preserve every original diagnostic and add 15 broken uses and two controls', () => {
  checkExpansion('holdout', 'expanded', 17, 23);
});

test('third expansion pins 10 broken uses and 10 controls alongside all original diagnostics', () => {
  checkExpansion('third', 'third-expanded', 20, 22);
  const { set } = suite('third-expanded');
  assert.equal(new Set(set.pairs.flatMap(p => p.consumers)).size, 52);
  const hash = createHash('sha256');
  for (const file of ['additional.json', 'expanded-verdicts.json']) {
    hash.update(fs.readFileSync(path.join(root, 'third', file), 'utf8').replaceAll('\r\n', '\n'));
  }
  assert.equal(hash.digest('hex'), 'b8e2d0711858d0b265aa227c7e3827fbd1e729d98c72f16e81a4d1babda01522');
});

test('audit separates pair verdicts from API hits and rejects incomplete or mixed inputs', () => {
  const counts = { regression: 43, holdout: 8, expanded: 23, third: 12, 'third-expanded': 22 };
  for (const [mode, count] of Object.entries(counts)) {
    const { base, lock } = suite(mode);
    const tool = { outcome: 'ok', changes: [{ symbolPath: 'unrelated', kind: 'export-removed',
      severity: 'major', confidence: 'proven' }], major: 1, majorProven: 1 };
    const report = { summary: { sha256: base.sha256 }, rows: base.pairs.map(({ key }) => ({ key, tool })) };
    const result = audit(report, mode);
    assert.equal(result.summary.strict.TP, count);
    assert.equal(result.summary.proven, 0);
    const positive = report.rows.find(r => lock.cases[r.key].broken);
    positive.tool = { ...tool, changes: [] };
    assert.throws(() => audit(report, mode), /Inconsistent findings/);
    positive.tool = { outcome: 'timeout' };
    const partial = audit(report, mode).summary;
    assert.equal(partial.targets, result.summary.strict.TP - 1);
    assert.equal(partial.unanswered, 1);
    assert.throws(() => audit({ ...report, summary: { sha256: 'other' } }, mode));
    report.rows[0] = report.rows[1];
    assert.throws(() => audit(report, mode));
  }
});

test('pin all three regression suites including the expanded labels and pair decisions', () => {
  const files = ['verdicts.json', 'holdout/verdicts.json', 'holdout/expanded-verdicts.json',
    'holdout/decisions.json', 'targets.json', 'third/decisions.json'];
  const digest = createHash('sha256');
  for (const file of files) digest.update(fs.readFileSync(path.join(root, file), 'utf8').replaceAll('\r\n', '\n'));
  assert.equal(digest.digest('hex'), '1f6cbb984766bffc8fbb153f6f712cc255a254115992e960b814dd06eae9bb4b');
  const { set, lock } = suite('holdout');
  const decisions = frozenDecisions(set, lock);
  assert.equal(Object.values(decisions).filter(r => r.strict).length, 24);
  assert.equal(Object.values(decisions).filter(r => r.review).length, 25);
  const key = set.pairs[0].key;
  lock.cases[key].broken = !lock.cases[key].broken;
  assert.throws(() => frozenDecisions(set, lock), /Changed regression target/);
});

test('third evaluation uses new packages and complete, attributable labels', () => {
  const { set, lock, targets } = suite('third');
  const decisions = frozenDecisions(set, lock, 'third');
  assert.equal(decisions['unplugin@3.5.0->3.6.0'].strict, true);
  const baseline = JSON.parse(fs.readFileSync(path.join(root, 'third/baseline.json')));
  assert.equal(set.sha256, baseline.summary.sha256);
  const digest = createHash('sha256');
  for (const name of ['targets', 'verdicts']) {
    digest.update(fs.readFileSync(path.join(root, 'third', name + '.json'), 'utf8').replaceAll('\r\n', '\n'));
  }
  assert.equal(digest.digest('hex'), 'fa0d6c8fbb25278fdf5baf9a7c8282959ea3c6be564ffe6c69eddd4a54f84e5d');
  const rows = set.pairs.map(({ key }) => ({ ...baseline.decisions[key], broken: lock.cases[key].broken }));
  const scored = rows.filter(r => r.strict !== null);
  assert.equal(scored.length, baseline.summary.scored);
  assert.equal(rows.length - scored.length, baseline.summary.unanswered);
  for (const field of ['strict', 'review']) assert.deepEqual(metrics(scored, field), baseline.summary[field]);
  checkDisjoint(set, 'third');
  assert.throws(() => checkDisjoint(known, 'third'), /Overlapping/);
  assert.throws(() => checkDisjoint(suite('holdout').set, 'third'), /Overlapping/);
  const packages = new Set(set.pairs.map(r => r.pkg));
  assert.equal(packages.size, 20);
  for (const pkg of packages) assert.equal(set.pairs.filter(r => r.pkg === pkg).length, 3);
  assert.deepEqual(Object.keys(targets).sort(), set.pairs.filter(r => lock.cases[r.key].broken).map(r => r.key).sort());
  for (const pair of set.pairs) {
    assert.equal(pair.old.split('.')[0], pair.nw.split('.')[0]);
    for (const d of lock.cases[pair.key].diagnostics) {
      assert.ok(pair.consumers.includes(d.file));
      assert.match(d.message, /error TS\d+:/);
    }
  }
});

test('fourth first run pins disjoint packages, diagnostics, attribution and scores', () => {
  const { set, lock, targets } = suite('fourth');
  checkDisjoint(set, 'fourth');
  assert.throws(() => checkDisjoint(suite('third').set, 'fourth'), /Overlapping/);
  const digest = createHash('sha256');
  for (const name of ['targets', 'verdicts', 'baseline']) {
    digest.update(fs.readFileSync(path.join(root, 'fourth', name + '.json'), 'utf8').replaceAll('\r\n', '\n'));
  }
  assert.equal(digest.digest('hex'), 'de04047b3de7f4babf2f76734b7d3944a005a29b7b3dedfb709c2bf53a24f5b2');
  const { summary, decisions } = JSON.parse(fs.readFileSync(path.join(root, 'fourth/baseline.json')));
  assert.equal(set.sha256, summary.sha256);
  const packages = new Set(set.pairs.map(p => p.pkg));
  assert.equal(packages.size, 20);
  for (const pkg of packages) assert.equal(set.pairs.filter(p => p.pkg === pkg).length, 3);
  const rows = set.pairs.map(({ key, old, nw, consumers }) => {
    assert.equal(old.split('.')[0], nw.split('.')[0]);
    for (const d of lock.cases[key].diagnostics) {
      assert.ok(consumers.includes(d.file));
      assert.match(d.message, /error TS\d+:/);
    }
    return { key, broken: lock.cases[key].broken, ...decisions[key] };
  });
  assert.deepEqual(Object.keys(targets).sort(), rows.filter(r => r.broken).map(r => r.key).sort());
  assert.equal(rows.filter(r => r.match === 'proven').length, summary.proven);
  assert.equal(rows.filter(r => ['proven', 'review'].includes(r.match)).length, summary.reviewed);
  assert.equal(rows.length, summary.scored);
  for (const field of ['strict', 'review']) assert.deepEqual(metrics(rows, field), summary[field]);
});
