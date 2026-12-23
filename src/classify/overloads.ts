import type { ApiChange } from '../types.js';
import type { ApiFunctionSignature } from '../extract/api-snapshot.js';

// The fewest arguments any of these signatures can be called with.
function minRequiredParams(signatures: ApiFunctionSignature[]): number {
  return signatures.reduce(
    (min, sig) => Math.min(min, sig.parameters.reduce(
      (count, p) => count + (p.isRest ? p.restMinLength ?? 0 : Number(!p.isOptional)), 0,
    )),
    Infinity,
  );
}

// Making a parameter required on ONE signature of an overloaded symbol does not
// take a call form away from anyone, so long as a sibling signature still accepts
// the old minimum argument count.
//
// commander 14.0.2 is the case: it dropped the `?` from the deprecated
// `outputHelp(cb)` overload while `outputHelp(context?: HelpContext)` sat ahead of
// it, so `outputHelp()` still resolves. The finding is true of the signature and
// false of the symbol, and `--strict` should not fail a release over it.
//
// A symbol with a single signature is untouched by this without needing a special
// case: its minimum required count IS that signature's, so making a parameter
// required always raises it (rxjs 7.8.2's `Subscriber#next` is exactly that, and
// it must keep failing the gate).
export function demoteShadowedRequiredParam(
  changes: ApiChange[],
  oldSignatures: ApiFunctionSignature[],
  newSignatures: ApiFunctionSignature[],
): ApiChange[] {
  if (minRequiredParams(newSignatures) > minRequiredParams(oldSignatures)) return changes;
  return changes.map((c) =>
    c.kind === 'required-param-added' ? { ...c, confidence: 'heuristic' as const } : c,
  );
}

// Decide which old overload each new overload should be compared against, as a
// list of `[oldIndex, newIndex]` pairs in declaration order.
//
// Pairing by raw array index is correct only while the overload count holds
// still. Insert one overload at the front and every later signature is diffed
// against the wrong sibling, which is where the measured false-positive floods
// come from: ioredis 5.11.1 -> 6.0.0 reported 1251 proven majors, and got
// 14.6.4 -> 14.6.5 — a published patch — reported 22.
//
// So: a minimum-cost, ORDER-PRESERVING alignment (Levenshtein over signature
// keys; match 0, substitute 1, insert 1, delete 1), with ties broken toward
// substitution.
//
// The tie-break is the load-bearing part. On a pure reorder (`[A,B]` -> `[B,A]`)
// two substitutions and delete-match-insert both cost 2, and taking
// substitution reproduces index pairing exactly, so a reorder still reports as
// the MAJOR it is. That matters because TypeScript resolves an overloaded call
// against the FIRST matching signature in declaration order and `ReturnType<T>`
// against the LAST, so reordering changes what consumers get. A set- or
// multiset-based match erases that distinction; it was tried once, it turned
// real breaks into PATCH, and it was reverted wholesale. Do not reintroduce it.
// The reorder fixtures in __test__ pin this behaviour.
//
// On an insertion (`[A,B]` -> `[X,A,B]`) one insert costs 1 against three
// substitutions at 3, so A pairs with A and B with B, and X is simply new.
export function alignSignatures(oldParts: string[][], newParts: string[][]): Array<[number, number]> {
  const n = oldParts.length;
  const m = newParts.length;
  const sub = (i: number, j: number): number => signatureDistance(oldParts[i], newParts[j]);
  // cost[i][j] = cheapest way to align oldParts[i..] against newParts[j..].
  const cost: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let j = 0; j <= m; j++) cost[n][j] = m - j;
  for (let i = 0; i <= n; i++) cost[i][m] = n - i;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      cost[i][j] = Math.min(cost[i + 1][j + 1] + sub(i, j), cost[i + 1][j] + 1, cost[i][j + 1] + 1);
    }
  }

  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    // Substitution is tested first, so a tie resolves to it.
    if (cost[i][j] === cost[i + 1][j + 1] + sub(i, j)) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (cost[i][j] === cost[i + 1][j] + 1) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}

// How different two signatures are: the share of their parts that do not match,
// with missing positions counted as differing. Exactly 0 only when identical.
//
// Grading the substitution cost, rather than charging a flat 1 for any mismatch,
// is what makes the alignment pick the *closest* sibling when an overload is
// added. axios 1.17.0 replaced `toJSON(asStrings?: boolean): RawAxiosHeaders`
// with three overloads; a flat cost ties all three, so the old signature paired
// with `toJSON(asStrings: true)` and reported a narrowed, newly-required
// parameter that no consumer ever saw.
//
// The clamp keeps the value strictly inside (0, 1) for non-identical signatures.
// A free substitution would let the alignment pair anything; a substitution
// costing a full 1 ties with delete-plus-insert and loses the closest-match
// preference. Staying under 1 also keeps a pure reorder cheaper as a positional
// substitution than as a delete/insert, which is what keeps a reorder reported as
// the MAJOR it is.
function signatureDistance(a: string[], b: string[]): number {
  const len = Math.max(a.length, b.length);
  if (len === 0) return 0;
  let differing = 0;
  for (let i = 0; i < len; i++) if (a[i] !== b[i]) differing++;
  return differing === 0 ? 0 : Math.min(0.9, Math.max(0.1, differing / len));
}
