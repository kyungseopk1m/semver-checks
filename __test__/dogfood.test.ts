import { describe, it, expect } from 'vitest';
import { compare } from '../src/index.js';
import { resolveSourceInput } from '../src/resolve/source-ref.js';

// Exercise the full registry → extraction → diff path with pinned tarballs.
const liveTest = process.env['SEMVER_CHECKS_NETWORK_TESTS'] ? describe : describe.skip;

function comparePublished(oldSpec: string, newSpec: string) {
  return compare({
    oldSource: resolveSourceInput(oldSpec, 'npm'),
    newSource: resolveSourceInput(newSpec, 'npm'),
  });
}

liveTest('dogfood: popular npm libraries', () => {
  // The root and non-secure declarations are identical in these two tarballs.
  it.each(['5.0.9', '5.0.7'])('nanoid %s -> 5.0.9 reports no changes', async (version) => {
    const report = await comparePublished(`nanoid@${version}`, 'nanoid@5.0.9');
    expect(report.recommended).toBe('patch');
    expect(report.changes).toEqual([]);
    expect(report.summary).toEqual({ major: 0, minor: 0, patch: 0, majorProven: 0, majorReview: 0 });
  }, 120_000);

  it('also resolves the unchanged nanoid subpath when selected explicitly', async () => {
    const report = await compare({
      oldSource: resolveSourceInput('nanoid@5.0.7', 'npm'),
      newSource: resolveSourceInput('nanoid@5.0.9', 'npm'),
      entry: 'non-secure/index.d.ts',
    });
    expect(report.recommended).toBe('patch');
    expect(report.changes).toEqual([]);
  }, 120_000);

  it('zod 3.22.0 -> 3.23.0 detects the new export and changed type guard', async () => {
    const report = await comparePublished('zod@3.22.0', 'zod@3.23.0');
    expect(report.recommended).toBe('major');
    expect(report.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ symbolPath: 'datetimeRegex', kind: 'export-added', severity: 'minor' }),
      expect.objectContaining({
        symbolPath: 'isValid', kind: 'return-type-changed', severity: 'major',
        confidence: 'heuristic', oldValue: 'arg0 is DIRTY<T> | OK<T>', newValue: 'arg0 is OK<T>',
      }),
    ]));
    // Both extendShape<string, {}> and extendShape<{}, number> now fail TS2344.
    const bounds = report.changes.filter(c => c.symbolPath === 'objectUtil.extendShape' &&
      c.kind === 'generic-constraint-changed');
    expect(bounds).toHaveLength(2);
    for (const bound of bounds) {
      expect(bound).toMatchObject({ oldValue: '(none)', newValue: 'object', severity: 'major', confidence: 'proven' });
    }
    // Regression baseline, not an assertion that every finding is a real break.
    // Review the diff against both tarballs before updating these counts.
    expect(report.summary).toEqual({ major: 80, minor: 23, patch: 0, majorProven: 14, majorReview: 66 });
  }, 180_000);
});
