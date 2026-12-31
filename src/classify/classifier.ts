import { gainsCallable, gainsConstantKey, shorterCallback } from './consumer-contracts.js';
import { versionLiteralUpdate } from './version-metadata.js';
import { addsNull } from './nullability.js';
import { buildTypeParamRenameMap, combineRenames, renameTypeText } from './type-renames.js';
import { alignSignatures, demoteShadowedRequiredParam } from './overloads.js';
import {
  type BaseLookups, heritageBaseName, droppedBaseLosesMembers, memberDeclaredByBases,
  heritageComparisonKey, heritageDisplay, movedOntoABase, namesAnUnresolvedBase, classHeritageChange, plainName,
} from './heritage.js';
import type { ApiSnapshot, ApiSymbol, ApiFunctionSymbol, ApiInterfaceSymbol, ApiInterfaceProperty, ApiInterfaceMethod, ApiEnumSymbol, ApiClassSymbol, ApiTypeAliasSymbol, ApiVariableSymbol, ApiNamespaceSymbol, ApiTypeParameter, ApiFunctionSignature, ApiIndexSignature } from '../extract/api-snapshot.js';
import { isUnresolved } from '../extract/api-snapshot.js';
import type { ApiChange, Confidence } from '../types.js';
import { clearVarianceScope, compareTypeText, setVarianceScope, type TypeRelation } from './variance.js';
import { UNPRINTABLE_SUFFIX } from '../extract/unprintable.js';

// Confidence for a MAJOR emitted from a type-text comparison. The position
// records which variance direction is already known safe (and thus excluded
// before this major was emitted):
//   - 'param'     : contravariant — a widening was demoted to minor, so a major
//                   here is a narrowing/unrelated change, a genuine break.
//   - 'return'    : covariant — a narrowing was demoted to minor, so a major here
//                   is a widening/unrelated change, a genuine break.
//   - 'invariant' : type alias / variable / property — no direction is safe, so a
//                   one-directional relation still *could* be safe in practice
//                   (the verified FPs: clsx input-union widening). We can't prove
//                   it, so it is review-only.
// A bailed probe (null) is always review; a fully-resolved "unrelated" relation
// (both directions fail) is always proven — the tool decided the types share no
// assignability, which is structurally confident.
function typeChangeConfidence(relation: TypeRelation | null, position: 'param' | 'return' | 'invariant'): Confidence {
  if (relation === null) return 'heuristic';
  if (relation.loss && (relation.oldToNew && relation.newToOld || position !== 'invariant')) {
    return relation.loss.proven || (position === 'param' ? !relation.oldToNew : !relation.newToOld) ? 'proven' : 'heuristic';
  }
  if (!relation.oldToNew && !relation.newToOld) return 'proven';
  return position === 'invariant' ? 'heuristic' : 'proven';
}

// MAJOR kinds whose confidence needs no analysis: the change IS the evidence.
// A member that was there and now is not, or a call that now demands an argument
// it did not, breaks every consumer touching it, whatever the types involved.
//
// Everything else defaults to review-only (see `resolveConfidence`). That default
// is the point: `--strict` used to promote all 47 major-emitting rules to proven
// by inheritance, so its promise ("only confident breaks fail CI") rested on one
// unexamined line. Measured against a tsc oracle over real minor/patch releases,
// most of those rules could not show a single true positive. A rule earns proven
// here by evidence, or it computes its own confidence at the emit site.
const PROVEN_KINDS: ReadonlySet<string> = new Set([
  'export-removed',
  'property-removed',
  'class-property-removed',
  'class-method-removed',
  'required-param-added',
  'interface-method-removed',
  'required-interface-method-added',
  'required-property-added',
]);

// The confidence a change carries once the kind-based default is applied. A rule
// that computed its own confidence keeps it; a rule that never made the decision
// gets one made for it.
export function resolveConfidence(change: ApiChange): Confidence {
  return change.confidence ?? (PROVEN_KINDS.has(change.kind) ? 'proven' : 'heuristic');
}

// Spread into a change literal by a rule that actually decided. Both branches are
// explicit: an omitted `proven` would fall through to the kind-based default and
// throw away the variance analysis that produced it.
function gradedConfidence(confidence: Confidence): { confidence: Confidence } {
  return { confidence };
}

// Both directions hold and no consumer loses a key, a write or an argument type.
function isEquivalent(relation: TypeRelation | null): boolean {
  return relation !== null && relation.oldToNew && relation.newToOld && !relation.loss;
}

function lossNote(relation: TypeRelation | null): string {
  return relation?.loss ? ` (${relation.loss.reason})` : '';
}

interface InvariantCompare {
  equivalent: boolean;
  // Confidence of the *change* when not equivalent (meaningless when equivalent).
  confidence: Confidence;
  // Whether the variance probe reached a verdict at all. `confidence` cannot say:
  // it reads 'heuristic' both for a probe that bailed and for one that resolved a
  // one-directional relation, and those are opposite epistemic states.
  resolved: boolean;
  // What the consumer loses, ready to append to a message.
  note?: string;
}

// An optional property's declared type already admits `undefined`, so whether the
// author spelled it out is not something a consumer can observe: `tls?: T` and
// `tls?: T | undefined` read the same and accept the same writes, and even under
// `exactOptionalPropertyTypes` the spelled-out form is strictly the more
// permissive of the two. ioredis 5.9.2 -> 5.9.3 wrote it out on two Sentinel
// options and nothing broke, but the two texts differ, so the probe compared
// `T` against `T | undefined`, called it a widening, and reported a proven break.
//
// Both sides are given the `| undefined` rather than having it stripped, because
// stripping means parsing a union out of a type text while `(T) | undefined` is
// a rewrite that cannot go wrong. The parentheses matter: `() => void` would
// otherwise become a function returning `void | undefined`.
function optionalAware(text: string, bothOptional: boolean): string {
  return bothOptional ? `(${text}) | undefined` : text;
}

// Compare two type texts in an invariant position (interface/class property),
// alpha-renaming the new text onto the container's generic scope first. Returns
// whether they are equivalent and, if not, the confidence of the resulting break.
function invariantTextCompare(
  oldText: string,
  newRaw: string,
  containerRename: Map<string, string> | null,
  ctx?: { typeParameters: ApiTypeParameter[] },
  side?: 'read' | 'write',
): InvariantCompare {
  const newText = renameTypeText(newRaw, containerRename);
  if (oldText === newText) return { equivalent: true, confidence: 'proven', resolved: true };
  const relation = compareTypeText(oldText, newText, ctx);
  if (!relation && side === 'read' && gainsCallable(oldText, newText)) {
    return { equivalent: false, confidence: 'proven', resolved: false };
  }
  if (!relation && side && !oldText.includes(UNPRINTABLE_SUFFIX) && !newText.includes(UNPRINTABLE_SUFFIX) &&
      (side === 'read' ? addsNull(oldText, newText) : addsNull(newText, oldText))) {
    return { equivalent: false, confidence: 'proven', resolved: false };
  }
  if (relation?.oldToNew && relation.newToOld && relation.loss) {
    return { equivalent: false, confidence: relation.loss.proven ? 'proven' : 'heuristic', resolved: false, note: lossNote(relation) };
  }
  return {
    equivalent: isEquivalent(relation),
    confidence: typeChangeConfidence(relation, 'invariant'),
    resolved: relation !== null,
    note: lossNote(relation),
  };
}

// A property's read and write types are compared separately; the property is a
// proven break only when a *non-equivalent* side resolved to a genuine break.
function propTypeConfidence(read: InvariantCompare, write: InvariantCompare, promoteResolved = false): Confidence {
  const broke = (c: InvariantCompare): boolean =>
    !c.equivalent && (c.confidence === 'proven' || (promoteResolved && c.resolved));
  return broke(read) || broke(write) ? 'proven' : 'heuristic';
}

// Spread into a signature/constructor wrapper change. The wrapper is proven when
// at least one of its major sub-changes is itself proven; if every major sub is
// review-only, so is the wrapper. A non-major wrapper leaves confidence to the
// default, where it carries no meaning anyway.
//
// Sub-changes are read through `resolveConfidence`: a sub that never decided is
// undefined here, and treating undefined as proven would let the wrapper claim a
// confidence its parts do not have.
function maybeWrapper(subChanges: ApiChange[]): { confidence: Confidence } | Record<string, never> {
  const majors = subChanges.filter((c) => c.severity === 'major');
  if (majors.length === 0) return {};
  return { confidence: majors.some((c) => resolveConfidence(c) === 'proven') ? 'proven' : 'heuristic' };
}

// The extractor hands out one object per declaration, so `export * as z` next to
// `export *`, or two subpaths served by one file, hold the same objects twice. What
// the entry points themselves export is what a namespace alias need not repeat.
let directPairs = new Map<ApiSymbol | undefined, Set<ApiSymbol | undefined>>();
// Findings already reported for a declaration, by the pair of objects compared.
// Every entry point is still compared: one that exports more of the package can
// prove what a narrower one could only flag.
let reportedFor = new WeakMap<ApiSymbol, WeakMap<ApiSymbol, Set<string>>>();

// The members behind each `sameAs`, and the pairs of namespaces compared so far: a loop
// between modules ends at the first pair it meets again. Repeats wait in a queue, since
// two loops of different length can take more steps than the call stack holds.
let loopListings = new WeakMap<ApiSymbol, Record<string, ApiSymbol>>();
let comparedNamespaces = new WeakMap<object, WeakSet<object>>();
let queuedRepeats: Array<() => ApiChange[]> = [];

function linkLoops(entry: Record<string, ApiSymbol>): void {
  const find = (at: string[]): Record<string, ApiSymbol> | undefined => {
    let symbols = entry;
    for (let i = 0; i < at.length; i++) {
      let key = at[i];
      // Members of a namespace merged with a value are listed as `value.member`.
      while (symbols[key]?.kind !== 'namespace' && i + 1 < at.length) key += `.${at[++i]}`;
      const next = symbols[key];
      if (next?.kind !== 'namespace') return undefined;
      symbols = next.symbols;
    }
    return symbols;
  };
  const seen = new Set<object>();
  const visit = (symbols: Record<string, ApiSymbol>): void => {
    if (seen.has(symbols)) return;
    seen.add(symbols);
    for (const symbol of Object.values(symbols)) {
      if (symbol.kind !== 'namespace') continue;
      const listing = symbol.sameAs === undefined ? undefined : find(symbol.sameAs);
      if (listing) loopListings.set(symbol, listing);
      visit(symbol.symbols);
    }
  };
  visit(entry);
}

function dropReported(before: ApiSymbol, after: ApiSymbol, symbolPath: string, changes: ApiChange[]): ApiChange[] {
  const byNew = reportedFor.get(before) ?? new WeakMap<ApiSymbol, Set<string>>();
  reportedFor.set(before, byNew);
  const known = byNew.get(after) ?? new Set<string>();
  const key = (c: ApiChange) => [c.kind, c.severity, c.confidence, c.symbolPath.slice(symbolPath.length)].join('|');
  const fresh = changes.filter((c) => !known.has(key(c)));
  byNew.set(after, new Set([...known, ...changes.map(key)]));
  return fresh;
}

// A name exported as both a type and a value is listed as `Foo` and `typeof Foo`. When
// the other side has one of the two, compare it with its own half. A class or an enum
// is both at once, so there the value half has nothing of its own to compare with. The
// values of a merged namespace are listed as `Foo.x`, so they are gathered back into one.
function alignTypeAndValue(
  before: Record<string, ApiSymbol>,
  after: Record<string, ApiSymbol>,
): [Record<string, ApiSymbol>, Record<string, ApiSymbol>] {
  const align = (split: Record<string, ApiSymbol>, other: Record<string, ApiSymbol>): void => {
    for (const key of Object.keys(split)) {
      const [, owner, own] = /^(|.*\.)typeof (.*)$/s.exec(key) ?? [];
      if (own === undefined || other[key]) continue;
      const name = owner + own;
      const kind = other[name]?.kind;
      if (kind === 'class' || kind === 'enum') {
        delete split[key];
        continue;
      }
      const values = Object.keys(other).filter((k) => k.startsWith(`${name}.`) && holdsValue(other[k]));
      if (kind !== 'variable' && kind !== 'function' && values.length > 0) {
        other[key] = { kind: 'namespace', name, symbols: Object.fromEntries(values.map((k) => [k.slice(name.length + 1), other[k]])) };
        for (const k of values) delete other[k];
        continue;
      }
      // Inside a merged namespace the added type can shadow the one the value names, or
      // come with a value that became const. Neither shows, so the pair stays unaligned.
      if (owner || (kind !== 'variable' && kind !== 'function')) continue;
      other[key] = other[name];
      delete other[name];
    }
  };
  const [oldSide, newSide] = [{ ...before }, { ...after }];
  align(oldSide, newSide);
  align(newSide, oldSide);
  return [oldSide, newSide];
}

export function classifyChanges(oldSnap: ApiSnapshot, newSnap: ApiSnapshot): ApiChange[] {
  const changes: ApiChange[] = [];

  const oldEntries = oldSnap.entrypoints;
  const newEntries = newSnap.entrypoints;

  directPairs = new Map();
  reportedFor = new WeakMap();
  loopListings = new WeakMap();
  comparedNamespaces = new WeakMap();
  for (const subpath of Object.keys(oldEntries)) {
    if (!newEntries[subpath]) continue;
    linkLoops(oldEntries[subpath]);
    linkLoops(newEntries[subpath]);
    const [before, after] = alignTypeAndValue(oldEntries[subpath], newEntries[subpath]);
    for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (!directPairs.has(before[name])) directPairs.set(before[name], new Set());
      directPairs.get(before[name])!.add(after[name]);
    }
  }

  // Removed entrypoints: dropping a published subpath breaks any consumer that
  // imports from it.
  for (const subpath of Object.keys(oldEntries)) {
    if (!newEntries[subpath]) {
      changes.push({
        kind: 'entrypoint-removed',
        severity: 'major',
        symbolPath: subpath,
        message: `Entry point '${subpath}' was removed`,
      });
    }
  }

  // Added entrypoints: a brand-new subpath is additive.
  for (const subpath of Object.keys(newEntries)) {
    if (!oldEntries[subpath]) {
      changes.push({
        kind: 'entrypoint-added',
        severity: 'minor',
        symbolPath: subpath,
        message: `Entry point '${subpath}' was added`,
      });
    }
  }

  // Common entrypoints: diff their symbols with the existing per-symbol logic.
  // The root '.' keeps bare symbol paths; subpaths prefix their symbols
  // (e.g. './utils#foo') so reports stay unambiguous across entry points. `#`
  // is chosen over `:` because GitHub Actions `::error::` property escaping
  // turns `:` into `%3A`, which would surface as `./utils%3Afoo` in annotations.
  // One file served under two subpaths is compared once, under the root when it is one.
  const comparedFiles = new Map<object, Set<object>>();
  for (const subpath of Object.keys(oldEntries).sort((a, b) => Number(b === '.') - Number(a === '.'))) {
    const newSymbols = newEntries[subpath];
    if (!newSymbols) continue;
    const compared = comparedFiles.get(oldEntries[subpath]) ?? new Set();
    if (compared.has(newSymbols)) continue;
    comparedFiles.set(oldEntries[subpath], compared.add(newSymbols));
    const prefix = subpath === '.' ? '' : `${subpath}#`;
    // The variance probe resolves type texts in a program of its own, which knows
    // nothing about the package unless it is told. Install this entry point's own
    // declarations for the duration of its diff so a text naming a package-local
    // type resolves instead of bailing to review-only. Scoping it per entry point
    // rather than per package keeps two subpaths that export the same name from
    // colliding. The scope is module state on the probe rather than a threaded
    // argument because every one of the probe's callers sits several frames below
    // here, and the probe already owns a process-wide project singleton.
    setVarianceScope(oldEntries[subpath], newSymbols);
    try {
      const origins = oldSnap.reexports?.[subpath]?.origins;
      const missing = newSnap.reexports?.[subpath]?.missing;
      changes.push(...classifySymbolMap(oldEntries[subpath], newSymbols, prefix, name => {
        const root = exportedName(name);
        const chain = origins?.[root];
        if (!Array.isArray(chain)) return;
        return missing?.find(m => chain.includes(m.pkg) && (!m.names || m.names.includes(root)))?.pkg;
      }));
      for (const compareRepeat of queuedRepeats) changes.push(...compareRepeat());
    } finally {
      queuedRepeats = [];
      clearVarianceScope();
    }
  }

  return changes;
}

// The name a package exports a listed symbol under: members of a merged namespace are
// listed as `Foo.bar` and a name with a dot as `"a.b"`.
const exportedName = (listed: string): string =>
  plainName(/^(?:typeof )?("(?:[^"\\]|\\.)*"|[^.]*)/.exec(listed)![1]);

// Only a function lists its members under names of their own, without the ones that every
// function has. A type has none a consumer could read.
const canHoldUnlisted = (owner: ApiSymbol, member: string): boolean => {
  if (owner.kind === 'interface' || owner.kind === 'type-alias') return false;
  return owner.kind !== 'function' || !!owner.openEnded || member === 'prototype' || member in Function.prototype;
};

const isDependencyProperty = (symbol?: ApiSymbol): boolean => symbol?.kind === 'variable' && !!symbol.external;

const movedToDependency = (symbolPath: string, before: ApiSymbol): ApiChange => ({
  kind: 'export-removed', severity: 'major', symbolPath, confidence: 'heuristic',
  message: `'${symbolPath}' now comes from a dependency and was not compared`,
  oldValue: before.kind,
});

// Compares two maps of exported symbols. `prefix` namespaces the symbol paths so
// the same logic can be reused for namespace bodies (prefix `Foo.`) recursively, where
// `nested` leaves out what an entry point reports under a name of its own.
function classifySymbolMap(
  before: Record<string, ApiSymbol>,
  after: Record<string, ApiSymbol>,
  prefix: string,
  unresolvedOrigin?: (name: string) => string | undefined,
  nested?: 'open' | 'closed',
): ApiChange[] {
  const changes: ApiChange[] = [];
  const [oldSymbols, newSymbols] = alignTypeAndValue(before, after);
  const repeated = (name: string): boolean => !!nested && !!directPairs.get(oldSymbols[name])?.has(newSymbols[name]);

  const pathOf = (name: string): string => name.replace(/(^|\.)typeof /, '$1');
  const byPath = new Map<string, ApiSymbol[]>();
  for (const [name, symbol] of Object.entries(newSymbols)) byPath.set(pathOf(name), [...byPath.get(pathOf(name)) ?? [], symbol]);
  // An unresolved name can stand for both a type and a value.
  const mayRemain = (path: string): boolean => !!byPath.get(path)?.some(isUnresolved) ||
    [...path.matchAll(/\./g)].some(({ index }) =>
      byPath.get(path.slice(0, index))?.some((owner) => canHoldUnlisted(owner, path.slice(index + 1))));

  // What comes from a dependency has nothing to compare. What moved there is still
  // worth a look. A name that did not resolve before counts as not exported.
  for (const name of new Set([...Object.keys(oldSymbols), ...Object.keys(newSymbols)])) {
    const [from, to] = [oldSymbols[name], newSymbols[name]];
    if (isUnresolved(from)) delete oldSymbols[name];
    if (!isDependencyProperty(from) && !isDependencyProperty(to) && !isUnresolved(to)) continue;
    if (oldSymbols[name] && !isDependencyProperty(from)) changes.push(movedToDependency(prefix + name, from));
    delete oldSymbols[name];
    delete newSymbols[name];
  }

  // Removed exports
  for (const name of Object.keys(oldSymbols)) {
    if (!newSymbols[name] && !repeated(name)) {
      const dependency = unresolvedOrigin?.(name);
      const unknown = nested === 'open' || mayRemain(pathOf(name));
      changes.push({
        kind: 'export-removed',
        severity: 'major',
        symbolPath: prefix + name,
        ...(dependency ? {
          confidence: 'heuristic' as const,
          message: `Cannot confirm export '${prefix + name}' because '${dependency}' did not resolve`,
        } : unknown ? {
          confidence: 'heuristic' as const,
          message: `Cannot confirm that '${prefix + name}' was removed because its owner is not fully listed`,
        } : { message: `Export '${prefix + name}' was removed` }),
        oldValue: oldSymbols[name].kind,
      });
    }
  }

  // Added exports
  for (const name of Object.keys(newSymbols)) {
    if (!oldSymbols[name] && !repeated(name)) {
      changes.push({
        kind: 'export-added',
        severity: 'minor',
        symbolPath: prefix + name,
        message: `Export '${prefix + name}' was added`,
        newValue: newSymbols[name].kind,
      });
    }
  }

  // Changed exports
  for (const name of Object.keys(oldSymbols)) {
    const oldSym = oldSymbols[name];
    const newSym = newSymbols[name];
    if (!newSym || repeated(name)) continue;

    changes.push(
      ...dropReported(oldSym, newSym, prefix + name, classifySymbolChanges(prefix + name, oldSym, newSym, {
        old: (baseName) => {
          const sym = oldSymbols[baseName];
          return sym?.kind === 'interface' || sym?.kind === 'class' ? sym : undefined;
        },
        new: (baseName) => {
          const sym = newSymbols[baseName];
          return sym?.kind === 'interface' || sym?.kind === 'class' ? sym : undefined;
        },
      })),
    );
  }

  return changes;
}

// Render one function signature as object-type-member syntax (no leading name):
// `<T>(x: string): number`. Used to reconstruct an interface's structural text.
function signatureMemberText(sig: ApiFunctionSignature): string {
  const tps = sig.typeParameters.length
    ? `<${sig.typeParameters
        .map(
          (tp) =>
            `${tp.name}${tp.constraint ? ` extends ${tp.constraint.text}` : ''}${tp.default ? ` = ${tp.default.text}` : ''}`,
        )
        .join(', ')}>`
    : '';
  const params = sig.parameters
    .map((p) => `${p.isRest ? '...' : ''}${p.name}${p.isOptional ? '?' : ''}: ${p.type.text}`)
    .join(', ');
  return `${tps}(${params}): ${sig.returnType.text}`;
}

// Render a method's signatures as a callable object type — `{ (a: string): void }`,
// or an overload set as `{ (a: string): void; (a: number): void }`. This is the
// type a method *member* would have if written as a function-typed property, so a
// shorthand-vs-property refactor (`f(): void` <-> `f: () => void`, which TypeScript
// treats as mutually assignable) can be compared as types rather than read as a
// remove-and-re-add of two different member kinds.
function methodAsPropertyText(m: ApiInterfaceMethod): string {
  return `{ ${m.signatures.map(signatureMemberText).join('; ')} }`;
}

// Reconstruct an interface as the equivalent object-type text so it can be
// compared structurally against a type alias. The output need not be byte-perfect
// TypeScript: if it fails to parse, the variance probe yields an undecidable
// relation and the caller keeps the conservative major verdict.
function interfaceToTypeText(iface: ApiInterfaceSymbol): string {
  const members: string[] = [];
  for (const p of iface.properties) {
    members.push(`${p.isReadonly ? 'readonly ' : ''}${p.name}${p.isOptional ? '?' : ''}: ${p.type.text}`);
    // A get/set accessor whose setter type differs from the getter (write-side
    // narrowing) is breaking even though the read type is unchanged. A type-alias
    // property cannot express a divergent write type, so emitting it as an extra
    // synthetic member guarantees the canonical shapes differ — the comparison can
    // never silently equate a narrowed setter with a plain property.
    if (p.writeType) members.push(`${p.name} [[write]]: ${p.writeType.text}`);
  }
  for (const m of iface.methods) {
    for (const sig of m.signatures) {
      members.push(`${m.name}${m.isOptional ? '?' : ''}${signatureMemberText(sig)}`);
    }
  }
  for (const sig of iface.callSignatures ?? []) members.push(signatureMemberText(sig));
  for (const sig of iface.constructSignatures ?? []) members.push(`new ${signatureMemberText(sig)}`);
  for (const ix of iface.indexSignatures ?? []) {
    members.push(`${ix.isReadonly ? 'readonly ' : ''}[__key: ${ix.keyType}]: ${ix.valueType.text}`);
  }
  return `{ ${members.join('; ')} }`;
}

// Canonical, order-independent rendering of an object-literal type's members:
// split on top-level `;`, normalize whitespace, sort. Returns null when the text
// is not an object literal (`{ ... }`) — e.g. a union or primitive alias, which a
// shape comparison cannot vouch for. Member types are compared as text, so an
// equal result is a *sufficient* (not necessary) proof of structural identity and
// needs no type resolution — unlike the variance probe, which bails on the
// package-internal types that interface members routinely reference.
function canonicalObjectShape(text: string): string | null {
  const t = text.trim();
  if (!t.startsWith('{') || !t.endsWith('}')) return null;
  const inner = t.slice(1, -1);
  const members: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let buf = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      buf += ch;
      if (ch === quote && inner[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '{' || ch === '(' || ch === '[') depth++;
    else if (ch === '}' || ch === ')' || ch === ']') depth--;
    if (ch === ';' && depth === 0) {
      members.push(buf);
      buf = '';
      continue;
    }
    buf += ch;
  }
  members.push(buf);
  const norm = members
    .map((m) => m.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    // Normalize an index signature's key *name* (the identifier is arbitrary:
    // `[k: string]` and `[__key: string]` denote the same signature). Only the
    // leading `[ident:` is rewritten — the key *type*, value type, and `readonly`
    // are preserved, so distinct index signatures never collapse. `[K in ...]`
    // mapped types are not matched (they have `in`, not `:`), and a nested index
    // signature inside a member value is left untouched (it is not at offset 0).
    .map((m) => m.replace(/^(readonly )?\[\s*[A-Za-z_$][\w$]*\s*:/, '$1[__key:'))
    .sort();
  return norm.length ? norm.join('; ') : '{empty}';
}

// A type alias and an interface that describe the same shape are interchangeable
// for every consumer (`type X = {...}` <-> `interface X {...}` is a routine,
// non-breaking refactor). Type parameters are aligned by alpha-rename so
// `type X<T> = {...}` and `interface X<S> {...}` still match. Equivalence is
// proven only by an identical canonical member set — deliberately NOT by
// structural assignability, which is blind to write-side breaks: TypeScript
// reports `{ a: T }` and `{ readonly a: T }` (and a narrowed setter) as mutually
// assignable, so an assignability check would erase a real breaking change. The
// canonical text comparison preserves `readonly`, optionality, and a synthetic
// write-type member, so any of those differing leaves the conservative major
// verdict in place. (A purely stylistic member rewrite that text comparison can't
// see through stays conservatively major — sound, never a false negative.)
function typeAliasInterfaceEquivalent(ta: ApiTypeAliasSymbol, iface: ApiInterfaceSymbol): boolean {
  if (ta.typeParameters.length !== iface.typeParameters.length) return false;
  // An `extends` clause pulls in inherited members that are not part of the
  // interface's own captured members, so the canonical shape would understate the
  // real type (a base may add required members). Can't prove equivalence — stay
  // conservatively major.
  if ((iface.heritage?.length ?? 0) > 0) return false;
  const rename = buildTypeParamRenameMap(ta.typeParameters, iface.typeParameters);
  const aliasText = ta.type.text;
  const ifaceText = renameTypeText(interfaceToTypeText(iface), rename);
  if (aliasText.trim() === ifaceText.trim()) return true;
  const aliasShape = canonicalObjectShape(aliasText);
  return aliasShape !== null && aliasShape === canonicalObjectShape(ifaceText);
}

const VALUE_KINDS: ReadonlySet<ApiSymbol['kind']> = new Set(['class', 'function', 'variable', 'enum']);
const holdsValue = (symbol: ApiSymbol): boolean =>
  symbol.kind === 'namespace' ? Object.values(symbol.symbols).some(holdsValue) : VALUE_KINDS.has(symbol.kind);

function classifySymbolChanges(name: string, oldSym: ApiSymbol, newSym: ApiSymbol, bases?: BaseLookups): ApiChange[] {
  if (oldSym.kind === 'class' && oldSym.valueExport && newSym.kind === 'class' && newSym.typeOnly) {
    return [{
      kind: 'export-removed', severity: 'major', symbolPath: name, confidence: 'proven',
      message: `Class '${name}' is now exported only as a type`,
      oldValue: 'class', newValue: 'type-only class',
    }];
  }
  if (oldSym.kind !== newSym.kind) {
    // A type-alias <-> interface conversion with a structurally equivalent shape
    // is a non-breaking refactor, not an export removal.
    const taIfacePair =
      oldSym.kind === 'type-alias' && newSym.kind === 'interface'
        ? ([oldSym, newSym] as const)
        : oldSym.kind === 'interface' && newSym.kind === 'type-alias'
          ? ([newSym as ApiTypeAliasSymbol, oldSym as ApiInterfaceSymbol] as const)
          : null;
    if (taIfacePair && typeAliasInterfaceEquivalent(taIfacePair[0], taIfacePair[1])) {
      // The shapes match, but a concurrent type-parameter constraint/default change
      // (`<T extends string>` -> `<T extends number>`) is still breaking and lives
      // only in classifyTypeParamChanges. Read the params straight off old/new so
      // the diff stays old->new regardless of which side is the alias. Generics are
      // written explicitly in both forms, so this is a 'type' context.
      const oldTPs = (oldSym as ApiTypeAliasSymbol | ApiInterfaceSymbol).typeParameters;
      const newTPs = (newSym as ApiTypeAliasSymbol | ApiInterfaceSymbol).typeParameters;
      return classifyTypeParamChanges(name, oldTPs, newTPs, 'type');
    }
    return [{
      kind: 'export-removed',
      severity: 'major',
      symbolPath: name,
      message: `'${name}' changed kind from '${oldSym.kind}' to '${newSym.kind}'`,
      oldValue: oldSym.kind,
      newValue: newSym.kind,
      // Review-only, and deliberately not inheriting `export-removed`'s proven
      // grade: nothing was removed. The name still resolves, it just resolves to
      // a different declaration form, and the equivalence check above could not
      // decide the shapes match. A form change genuinely can break (an interface
      // has no implicit index signature, so it stops satisfying
      // `Record<string, unknown>`), but usually does not — ky flipped
      // `KyRequest`/`KyResponse` between the two forms in 1.12.0 and back in
      // 1.13.0, and no consumer noticed either way. A value replaced by a type
      // is different: `new C()`, `f()` and `E.A` stop compiling, so it is proven.
      // `valueExport` rules out an old value consumers could only see as a type
      // (`export type { C }`), and `typeOnly` a value still declared under the name.
      confidence:
        VALUE_KINDS.has(oldSym.kind) && 'valueExport' in oldSym && oldSym.valueExport && 'typeOnly' in newSym && newSym.typeOnly
          ? 'proven'
          : 'heuristic',
    }];
  }

  switch (oldSym.kind) {
    case 'function': {
      const next = newSym as ApiFunctionSymbol;
      const changes = classifyFunctionChanges(name, oldSym, next);
      const lost = lostWrite(oldSym, next);
      if (lost) {
        changes.push({ kind: 'variable-type-changed', severity: 'major', symbolPath: name,
          message: `'${name}' ${lost}`, confidence: 'heuristic' });
      }
      const call = (s: ApiFunctionSignature): string => [...s.typeParameters.map((t) => t.constraint?.text),
        ...s.parameters.map((p) => `${p.isRest} ${p.isOptional} ${p.type.text}`)].join();
      const [had, has] = [oldSym, next].map((f) => ({
        free: f.signatures.filter((s) => !s.needsReceiver).map(call),
        bound: f.signatures.filter((s) => s.needsReceiver).map(call),
      }));
      if (has.bound.length > 0 && had.free.some((c) => !has.free.includes(c)) &&
          (has.free.length < had.free.length || has.bound.some((c) => !had.bound.includes(c)))) {
        changes.push({ kind: 'param-type-changed', severity: 'major', symbolPath: name,
          message: `'${name}' can no longer be called without its receiver`, confidence: 'heuristic' });
      }
      return withRewrite(name, oldSym, next, changes);
    }
    case 'interface':
      return classifyInterfaceChanges(name, oldSym, newSym as ApiInterfaceSymbol, bases);
    case 'enum':
      return classifyEnumChanges(name, oldSym, newSym as ApiEnumSymbol);
    case 'class': {
      const next = newSym as ApiClassSymbol;
      const changes = classifyClassChanges(name, oldSym, next, bases);
      if (oldSym.typeOnly && next.valueExport) {
        changes.push({ kind: 'export-added', severity: 'minor', symbolPath: name,
          message: "Previously type-only class '" + name + "' is now exported as a value" });
      }
      return changes;
    }
    case 'type-alias':
      return classifyTypeAliasChanges(name, oldSym as ApiTypeAliasSymbol, newSym as ApiTypeAliasSymbol);
    case 'variable':
      return classifyVariableChanges(name, oldSym as ApiVariableSymbol, newSym as ApiVariableSymbol);
    case 'namespace': {
      const next = newSym as ApiNamespaceSymbol;
      if (next.external && !oldSym.external) return [movedToDependency(name, oldSym)];
      if (oldSym.external) return [];
      const [from, to] = [oldSym, next].map((n) => (n.sameAs === undefined ? n.symbols : loopListings.get(n)));
      if (!from || !to) return [];
      const repeats = oldSym.sameAs !== undefined || next.sameAs !== undefined;
      if (repeats && comparedNamespaces.get(from)?.has(to)) return [];
      comparedNamespaces.set(from, (comparedNamespaces.get(from) ?? new WeakSet()).add(to));
      const members = () => classifySymbolMap(from, to, `${name}.`, undefined, next.openEnded ? 'open' : 'closed');
      if (!repeats) return members();
      queuedRepeats.push(members);
      return [];
    }
    default:
      return [];
  }
}

// Two generic-parameter defaults are interchangeable when they are mutually
// assignable: a consumer that omits the argument type-checks identically against
// either. Sibling type parameters are supplied as variance context so a default
// that references an earlier parameter (`<T, U = T>`) resolves rather than bailing.
// An undecidable relation (null) is treated as not-equivalent — the caller keeps
// the conservative major verdict.
//
// NOTE: there is deliberately NO `newDefault === 'any'` widening shortcut. It is
// unsound for conditional/distributive defaults — `<T = unknown>` -> `<T = any>`
// inside `T extends U ? ... : ...` can distribute and widen the resolved output
// of an omitting consumer (e.g. a literal-union result broadens), a real break.
// `compareTypeText` already bails (-> null -> major) whenever `any` is mentioned,
// so any default involving `any` stays conservatively major here.
function defaultsAreEquivalent(
  oldDefault: string,
  newDefault: string,
  typeParameters: ApiTypeParameter[],
): boolean {
  if (oldDefault === newDefault) return true;
  const relation = compareTypeText(oldDefault, newDefault, { typeParameters });
  return isEquivalent(relation);
}

// `genericContext` records where the type parameters live. In a *callable*
// context (a function/method signature) adding a parameter without a default is
// only a break when call sites pass explicit type arguments — and a return-only
// parameter (the verified nanoid FP) is inferred at the constraint and stays
// compatible — so `generic-param-required` is review-only. In a *type* context
// (interface/class/type-alias) the argument is always written explicitly, so the
// addition is a proven break.
function classifyTypeParamChanges(
  symbolPath: string,
  oldTPs: ApiTypeParameter[],
  newTPs: ApiTypeParameter[],
  genericContext: 'callable' | 'class' | 'type',
): ApiChange[] {
  const changes: ApiChange[] = [];

  // Removed type parameters (breaking)
  for (let i = newTPs.length; i < oldTPs.length; i++) {
    changes.push({
      kind: 'generic-param-removed',
      severity: 'major',
      symbolPath,
      message: `Generic parameter '${oldTPs[i].name}' was removed from '${symbolPath}'`,
      oldValue: oldTPs[i].name,
    });
  }

  // Added type parameters
  for (let i = oldTPs.length; i < newTPs.length; i++) {
    const tp = newTPs[i];
    if (!tp.hasDefault) {
      changes.push({
        kind: 'generic-param-required',
        severity: 'major',
        symbolPath,
        message: `Required generic parameter '${tp.name}' was added to '${symbolPath}'`,
        newValue: tp.name,
        ...(genericContext === 'callable' ? { confidence: 'heuristic' as const } : {}),
      });
    } else {
      changes.push({
        kind: 'generic-param-with-default',
        severity: 'minor',
        symbolPath,
        message: `Generic parameter '${tp.name}' with default was added to '${symbolPath}'`,
        newValue: tp.name,
      });
    }
  }
  // Compare constraints of existing type parameters. Alpha-rename lets us treat
  // `<T extends Box<T>>` and `<S extends Box<S>>` as the same constraint —
  // without it, the rename inside the constraint body would surface as a
  // spurious `generic-constraint-changed` MAJOR even though the constraint is
  // structurally identical.
  const commonCount = Math.min(oldTPs.length, newTPs.length);
  const tpRename = buildTypeParamRenameMap(oldTPs.slice(0, commonCount), newTPs.slice(0, commonCount));
  for (let i = 0; i < commonCount; i++) {
    const oldConstraint = oldTPs[i].constraint?.text ?? null;
    const newConstraintRaw = newTPs[i].constraint?.text ?? null;
    const newConstraintForCompare = newConstraintRaw === null ? null : renameTypeText(newConstraintRaw, tpRename);
    if (oldConstraint !== newConstraintForCompare) {
      const lostCall = Object.entries(oldTPs[i].constraintChecks ?? {}).find(
        ([args, accepted]) => accepted && newTPs[i].constraintChecks?.[args] === false,
      )?.[0];
      // Dependent bounds need a concrete instantiation. Substituting an
      // arbitrary type parameter in isolation cannot prove inclusion.
      const tokens = new Set(`${oldConstraint} ${newConstraintForCompare}`.match(/[\w$]+/g));
      const dependent = oldTPs.some(tp => tokens.has(tp.name));
      const relation = !dependent
        ? compareTypeText(oldConstraint ?? 'unknown', newConstraintForCompare ?? 'unknown')
        : null;
      if (lostCall || !relation?.oldToNew || !relation.newToOld) {
        const inferenceRisk = genericContext !== 'type' && oldTPs[i].primitiveConstraint &&
          !newTPs[i].primitiveConstraint;
        const relaxed = !lostCall && relation?.oldToNew && !inferenceRisk;
        changes.push({
          kind: 'generic-constraint-changed',
          severity: relaxed ? 'minor' : 'major',
          symbolPath,
          message: `Generic constraint on '${oldTPs[i].name}' ${relaxed ? 'relaxed' : 'changed'} in '${symbolPath}'` +
            (lostCall ? ` (no longer accepts <${lostCall}>)` : ''),
          oldValue: oldConstraint ?? '(none)',
          newValue: newConstraintRaw ?? '(none)',
          confidence: lostCall || (relation && !relation.oldToNew) ? 'proven' : 'heuristic',
        });
      }
    }

    // Default type arguments. Removing or changing a default breaks consumers
    // that rely on it (`X` resolves differently or no longer omits the arg);
    // adding one is a backward-compatible relaxation. Alpha-rename aligns the
    // new default onto the old parameter names so `<T = Box<T>>` and
    // `<S = Box<S>>` are recognised as the same default.
    const oldDefault = oldTPs[i].default?.text ?? null;
    const newDefaultRaw = newTPs[i].default?.text ?? null;
    const newDefaultForCompare = newDefaultRaw === null ? null : renameTypeText(newDefaultRaw, tpRename);
    if (oldDefault !== newDefaultForCompare) {
      if (oldDefault === null) {
        changes.push({
          kind: 'generic-param-default-added',
          severity: 'minor',
          symbolPath,
          message: `Default added to generic parameter '${oldTPs[i].name}' in '${symbolPath}'`,
          newValue: newDefaultRaw ?? '(none)',
        });
      } else if (
        newDefaultForCompare !== null &&
        defaultsAreEquivalent(oldDefault, newDefaultForCompare, oldTPs.slice(0, commonCount))
      ) {
        // A default change only breaks consumers who omit the argument, and only
        // when the type they now receive is incompatible. Mutually-assignable
        // defaults (e.g. `unknown` <-> `any`, or `readonly T[]` <-> `ReadonlyArray<T>`)
        // leave every omitting call site type-checking identically, so this is a
        // no-op. Concrete narrowing such as `string` -> `number` is NOT mutually
        // assignable and still falls through to the major branch below.
      } else {
        changes.push({
          kind: 'generic-param-default-changed',
          severity: 'major',
          symbolPath,
          message: `Default of generic parameter '${oldTPs[i].name}' changed in '${symbolPath}'`,
          oldValue: oldDefault,
          newValue: newDefaultRaw ?? '(none)',
          // The default only matters to consumers that omit the argument, and only
          // when the new default is incompatible. We could not prove that, so the
          // major is review-only.
          confidence: 'heuristic',
        });
      }
    }
  }

  return changes;
}

// Compare the subject by position, so changing only its name is harmless.
function predicateKey(sig: ApiFunctionSignature, rename: Map<string, string> | null = null): string {
  const p = sig.predicate;
  if (!p) return '';
  const subject = p.subject === 'this' ? 'this' : `arg${p.subject}`;
  return `${p.asserts ? 'asserts ' : ''}${subject}${p.target ? ' is ' + renameTypeText(p.target, rename) : ''}`;
}

// `extraTypeParameters` supplies the *container* generic scope when the
// signature is nested inside an interface / class (e.g. `interface Box<T> { f(x: T): T }`).
// The container parameters are merged into the variance context so bare
// generics resolve, with signature-local names shadowing same-named outer
// parameters (TypeScript's lexical scope rule); duplicates are dropped before
// they reach the synthesis to keep the probe declaration-error-free.
// `extraRename` carries the container-level alpha-rename map (e.g. when the
// container itself was renamed from `<T>` to `<S>`); it is combined with the
// signature-local rename so the new text is aligned to the old container *and*
// signature names before textual / variance comparison.
function compareFunctionSignature(
  symbolPath: string,
  oldSig: ApiFunctionSignature,
  newSig: ApiFunctionSignature,
  extraTypeParameters?: { old: ApiTypeParameter[]; new: ApiTypeParameter[] },
  extraRename?: Map<string, string> | null,
  overloaded = false,
): ApiChange[] {
  const changes: ApiChange[] = [];
  const oldParams = oldSig.parameters;
  const newParams = newSig.parameters;
  const sigRename = buildTypeParamRenameMap(oldSig.typeParameters, newSig.typeParameters);
  // Union both sides so the asymmetric case (old uses `<T>`, new uses `<U>`,
  // container also uses `<U>`) cannot accidentally include the container TP
  // *under the new name* and shadow the signature scope of the rewritten text.
  const sigNames = new Set<string>([
    ...oldSig.typeParameters.map((tp) => tp.name),
    ...newSig.typeParameters.map((tp) => tp.name),
  ]);
  const tpRename = combineRenames(extraRename ?? null, sigRename, sigNames);
  const oldContextTPs: ApiTypeParameter[] = [
    ...(extraTypeParameters?.old.filter((tp) => !sigNames.has(tp.name)) ?? []),
    ...oldSig.typeParameters,
  ];

  for (let i = oldParams.length; i < newParams.length; i++) {
    const p = newParams[i];
    if (p.isRest ? (p.restMinLength ?? 0) > 0 : !p.isOptional) {
      changes.push({
        kind: 'required-param-added',
        severity: 'major',
        symbolPath,
        message: `Required parameter '${p.name}' was added to '${symbolPath}'`,
        newValue: `${p.name}: ${p.type.text}`,
      });
    } else {
      changes.push({
        kind: 'optional-param-added',
        severity: 'minor',
        symbolPath,
        message: `Optional parameter '${p.name}' was added to '${symbolPath}'`,
        newValue: `${p.name}?: ${p.type.text}`,
      });
    }
  }

  for (let i = newParams.length; i < oldParams.length; i++) {
    changes.push({
      kind: 'param-removed',
      severity: 'major',
      symbolPath,
      message: `Parameter '${oldParams[i].name}' was removed from '${symbolPath}'`,
      oldValue: `${oldParams[i].name}: ${oldParams[i].type.text}`,
    });
  }

  const minLen = Math.min(oldParams.length, newParams.length);
  for (let i = 0; i < minLen; i++) {
    const oldP = oldParams[i];
    const newP = newParams[i];
    for (const read of oldP.callbackReads ?? []) {
      const next = newP.callbackReads?.find(r =>
        r.callback === read.callback && r.position === read.position && r.field === read.field);
      if (!next || !next.values.some(value => !read.values.includes(value))) continue;
      changes.push({
        kind: 'param-type-changed',
        severity: 'major',
        confidence: 'proven',
        symbolPath: `${symbolPath}.${oldP.name}.${read.callback}.arg${read.position}.${read.field}`,
        message: `Callback '${read.callback}' can receive new values for '${read.field}' in '${symbolPath}'`,
        oldValue: read.values.map(v => JSON.stringify(v)).join(' | '),
        newValue: next.values.map(v => JSON.stringify(v)).join(' | '),
      });
    }
    const lostField = oldP.projection?.defined.find(key => newP.projection?.optional.includes(key));
    const lostString = oldP.type.text === 'string' && newP.stringOrBuffer;
    const lostMutation = oldP.readonlyTuple === false && newP.readonlyTuple === true;
    const nullableElement = oldP.restNulls && newP.restNulls &&
      ((!oldP.restNulls.null && newP.restNulls.null) || (!oldP.restNulls.undefined && newP.restNulls.undefined));
    // A rest <-> non-rest change rewrites the call-site arity contract (e.g.
    // `f("a", "b")` vs `f(["a", "b"])`), so it is always breaking and takes
    // priority over — and subsumes — any concurrent type change. Only when the
    // rest modifier is unchanged do we apply variance analysis to the type.
    if (oldP.isRest !== newP.isRest) {
      changes.push({
        kind: 'param-type-changed',
        severity: 'major',
        symbolPath: `${symbolPath}.${oldP.name}`,
        message: `Parameter '${oldP.name}' rest modifier changed in '${symbolPath}'`,
        oldValue: oldP.isRest ? `...${oldP.name}: ${oldP.type.text}` : `${oldP.name}: ${oldP.type.text}`,
        newValue: newP.isRest ? `...${newP.name}: ${newP.type.text}` : `${newP.name}: ${newP.type.text}`,
      });
    } else if (
      oldP.isRest &&
      (newP.restMinLength ?? 0) > (oldP.restMinLength ?? 0) &&
      // Persisted snapshots from before tuple metadata only have the text.
      (oldP.restMinLength !== undefined || oldP.type.text !== renameTypeText(newP.type.text, tpRename))
    ) {
      changes.push({
        kind: 'required-param-added',
        severity: 'major',
        symbolPath,
        message: `Rest parameter '${newP.name}' requires more arguments in '${symbolPath}'`,
        oldValue: oldP.type.text,
        newValue: newP.type.text,
      });
    } else if (lostField !== undefined || lostMutation || lostString || nullableElement) {
      const reason = lostField !== undefined ? `property '${lostField}' became optional`
        : lostString ? 'value can now be a Buffer'
        : lostMutation ? 'tuple became readonly' : 'rest elements gained null or undefined';
      changes.push({
        kind: 'param-type-changed',
        severity: 'major',
        symbolPath: `${symbolPath}.${oldP.name}`,
        message: `Reading parameter '${oldP.name}' in '${symbolPath}' changed because its ${reason}`,
        oldValue: oldP.type.text,
        newValue: newP.type.text,
        confidence: 'proven',
      });
    } else if (
      oldP.isOptional &&
      !newP.isOptional &&
      impliedUndefinedCores(oldP.type.text).includes(renameTypeText(newP.type.text, tpRename).trim())
    ) {
      // Nothing but the optionality changed; the transition below reports it.
    } else if (oldP.type.text !== renameTypeText(newP.type.text, tpRename)) {
      // Parameters are contravariant: existing callers keep passing the *old*
      // type, so a change is non-breaking only if the old type is still assignable
      // to the new one (widening). Equivalent texts (e.g. `readonly T[]` vs
      // `ReadonlyArray<T>`) are no-ops. Undecidable relations stay conservatively major.
      // The new text is alpha-renamed onto the old type-parameter names so that
      // a pure generic rename (`<T>(x: T)` → `<S>(x: S)`) collapses to a no-op
      // before variance probing runs. The shared type-parameter scope is also
      // handed to variance so bare generics (`T | undefined` vs `T`) resolve
      // against same-named declarations instead of bailing as undecidable.
      // An optional parameter accepts `undefined` whether or not its text says
      // so: a declaration file prints `message?: string` as `string | undefined`
      // and source prints `message = ''` as `string`. Probing the bare texts
      // reads that as a narrowing, so both sides get the `undefined` they take.
      const bothOptional = oldP.isOptional && newP.isOptional;
      const probeText = (t: string) => (bothOptional ? `(${t}) | undefined` : t);
      const relation = compareTypeText(
        probeText(oldP.type.text),
        probeText(renameTypeText(newP.type.text, tpRename)),
        { typeParameters: oldContextTPs, input: true },
      );
      if (!isEquivalent(relation)) {
        if (relation !== null && relation.oldToNew && !relation.loss) {
          changes.push({
            kind: 'param-type-widened',
            severity: 'minor',
            symbolPath: `${symbolPath}.${oldP.name}`,
            message: `Parameter '${oldP.name}' type widened in '${symbolPath}'`,
            oldValue: oldP.type.text,
            newValue: newP.type.text,
          });
        } else {
          changes.push({
            kind: 'param-type-changed',
            severity: 'major',
            symbolPath: `${symbolPath}.${oldP.name}`,
            message: `Parameter '${oldP.name}' type changed in '${symbolPath}'${lossNote(relation)}`,
            oldValue: oldP.type.text,
            newValue: newP.type.text,
            ...gradedConfidence(!relation && shorterCallback(oldP.type.text, newP.type.text)
              ? 'proven'
              // Another overload can still take the argument.
              : overloaded && relation?.loss && relation.oldToNew ? 'heuristic' : typeChangeConfidence(relation, 'param')),
          });
        }
      }
    }
    // Rest tuple arity is handled above.
    // Do not double-report rest changes as optionality changes.
    if (!oldP.isRest && !newP.isRest && !oldP.isOptional && newP.isOptional) {
      changes.push({
        kind: 'optional-param-added',
        severity: 'minor',
        symbolPath: `${symbolPath}.${oldP.name}`,
        message: `Parameter '${oldP.name}' became optional in '${symbolPath}'`,
      });
    }
    if (!oldP.isRest && !newP.isRest && oldP.isOptional && !newP.isOptional) {
      changes.push({
        kind: 'required-param-added',
        severity: 'major',
        symbolPath: `${symbolPath}.${oldP.name}`,
        message: `Parameter '${oldP.name}' became required in '${symbolPath}'`,
      });
    }
  }

  // Predicates refine the caller before ordinary return variance applies.
  // Return types are covariant: consumers expect the *old* type, so a change is
  // non-breaking only if the new type is still assignable to the old one
  // (narrowing). Equivalent texts are no-ops; undecidable relations stay major.
  if (oldSig.predicate && predicateKey(oldSig) !== predicateKey(newSig, tpRename)) {
    const prev = oldSig.predicate;
    const next = newSig.predicate;
    const sameSubject = next && prev.subject === next.subject && prev.asserts === next.asserts;
    const relation = sameSubject && prev.target && next.target
      ? compareTypeText(prev.target, renameTypeText(next.target, tpRename), { typeParameters: oldContextTPs })
      : null;
    const retained = new Set(prev.union?.map(m => m.text) ?? [prev.target]);
    const extended = sameSubject && !oldContextTPs.length && next.union &&
      [...retained].every(text => next.union?.some(m => m.text === text)) &&
      next.union.some(m => m.independent && !retained.has(m.text));
    // Ordinary guards also narrow the false branch. Only an assertion
    // can safely narrow its target without checking the caller's else arm.
    if (!relation?.oldToNew || !relation.newToOld) {
      const narrowed = prev.asserts && relation?.newToOld;
      changes.push({
        kind: narrowed ? 'return-type-narrowed' : 'return-type-changed',
        severity: narrowed ? 'minor' : 'major',
        symbolPath,
        message: `Type predicate of '${symbolPath}' ${next ? 'changed' : 'was removed'}`,
        oldValue: predicateKey(oldSig),
        newValue: predicateKey(newSig) || newSig.returnType.text,
        confidence: !next || (relation ? !relation.newToOld : extended) ? 'proven' : 'heuristic',
      });
    }
  } else if (oldSig.returnType.text !== renameTypeText(newSig.returnType.text, tpRename)) {
    const relation = compareTypeText(
      oldSig.returnType.text,
      renameTypeText(newSig.returnType.text, tpRename),
      { typeParameters: oldContextTPs },
    );
    if (!isEquivalent(relation)) {
      if (relation !== null && relation.newToOld && !relation.loss) {
        changes.push({
          kind: 'return-type-narrowed',
          severity: 'minor',
          symbolPath,
          message: `Return type of '${symbolPath}' narrowed`,
          oldValue: oldSig.returnType.text,
          newValue: newSig.returnType.text,
        });
      } else {
        changes.push({
          kind: 'return-type-changed',
          severity: 'major',
          symbolPath,
          message: `Return type of '${symbolPath}' changed${lossNote(relation)}`,
          oldValue: oldSig.returnType.text,
          newValue: newSig.returnType.text,
          ...gradedConfidence(typeChangeConfidence(relation, 'return')),
        });
      }
    }
  }

  return changes;
}

function classifyFunctionChanges(name: string, oldFn: ApiFunctionSymbol, newFn: ApiFunctionSymbol): ApiChange[] {
  const changes: ApiChange[] = [];

  // Overload removed (breaking)
  if (newFn.signatures.length < oldFn.signatures.length) {
    changes.push({
      kind: 'overload-removed',
      severity: 'major',
      symbolPath: name,
      message: `Overload was removed from '${name}'`,
      oldValue: String(oldFn.signatures.length),
      newValue: String(newFn.signatures.length),
    });
  }

  // Overload added
  if (newFn.signatures.length > oldFn.signatures.length) {
    changes.push({
      kind: 'overload-added',
      severity: 'minor',
      symbolPath: name,
      message: `Overload was added to '${name}'`,
      oldValue: String(oldFn.signatures.length),
      newValue: String(newFn.signatures.length),
    });
  }

  // Compare aligned signature pairs
  for (const [oi, ni] of alignSignatures(
    oldFn.signatures.map((s) => signatureParts(s)),
    newFn.signatures.map((s) => signatureParts(s)),
  )) {
    const oldSig = oldFn.signatures[oi];
    const newSig = newFn.signatures[ni];
    changes.push(...compareFunctionSignature(name, oldSig, newSig, undefined, undefined, newFn.signatures.length > 1));
    changes.push(...classifyTypeParamChanges(name, oldSig.typeParameters, newSig.typeParameters, 'callable'));
  }

  return demoteShadowedRequiredParam(changes, oldFn.signatures, newFn.signatures);
}

// The type an optional parameter would have written without its optionality, in
// the spellings the serializer produces: `T | undefined`, and `(T) | undefined`
// when `T` needs parentheses inside a union.
//
// A parameter that merely became required goes from `T | undefined` to `T`, which
// the type comparison reads as a narrowing and reports on top of the optionality
// transition -- the same event, twice, and the duplicate carries a different kind
// so demoting one leaves the other on the gate.
//
// ponytail: string surgery, not a parser. A shape it does not recognise just
// falls through to the existing comparison, which over-reports rather than
// under-reports.
function impliedUndefinedCores(text: string): string[] {
  const trimmed = text.trim();
  const suffix = ' | undefined';
  if (!trimmed.endsWith(suffix)) return [trimmed];
  const core = trimmed.slice(0, -suffix.length).trim();
  const unwrapped = core.startsWith('(') && core.endsWith(')') ? core.slice(1, -1).trim() : null;
  return unwrapped === null ? [core] : [core, unwrapped];
}

// The comparable pieces of a signature: its type parameter list, each parameter,
// and its return type.
function signatureParts(sig: ApiFunctionSignature, rename: Map<string, string> | null = null): string[] {
  return [
    sig.typeParameters
      .map(
        (tp) =>
          tp.name +
          (tp.constraint ? ` extends ${renameTypeText(tp.constraint.text, rename)}` : '') +
          (tp.default ? ` = ${renameTypeText(tp.default.text, rename)}` : ''),
      )
      .join(', '),
    ...sig.parameters.map(
      (p) => `${p.isRest ? '...' : ''}${p.name}${p.isOptional ? '?' : ''}: ${renameTypeText(p.type.text, rename)}`,
    ),
    `=> ${predicateKey(sig, rename) || renameTypeText(sig.returnType.text, rename)}`,
  ];
}

// Canonical text of a call/construct signature, used to compare interface
// call/construct signature lists. Two signatures are the same iff their keys
// match. This is a conservative textual comparison (no variance relaxation):
// any real change surfaces as a major, an identical list is a no-op. An
// optional `rename` aligns the new side onto the old container's generic names
// so a pure container rename (`interface F<T> { (x: T): T }` vs `<S>`) collapses
// to a no-op; a rename of the signature's *own* type parameter stays an
// over-conservative major (acceptable under the false-major-is-safe asymmetry).
function signatureKey(sig: ApiFunctionSignature, rename: Map<string, string> | null = null): string {
  const tps = sig.typeParameters
    .map((tp) =>
      tp.name +
      (tp.constraint ? ` extends ${renameTypeText(tp.constraint.text, rename)}` : '') +
      (tp.default ? ` = ${renameTypeText(tp.default.text, rename)}` : ''),
    )
    .join(', ');
  const params = sig.parameters
    .map((p) => `${p.isRest ? '...' : ''}${p.name}${p.isOptional ? '?' : ''}: ${renameTypeText(p.type.text, rename)}`)
    .join(', ');
  return `${tps ? `<${tps}>` : ''}(${params}) => ${predicateKey(sig, rename) || renameTypeText(sig.returnType.text, rename)}`;
}

function indexSignatureKey(ix: ApiIndexSignature, rename: Map<string, string> | null = null): string {
  return `${ix.isReadonly ? 'readonly ' : ''}[${ix.keyType}]: ${renameTypeText(ix.valueType.text, rename)}`;
}

function sortedKeys<T>(items: T[] | undefined, toKey: (item: T) => string): string[] {
  return (items ?? []).map(toKey).sort();
}

// The container rename, minus any name shadowed by a signature's own type
// parameters (TypeScript's lexical scope makes the inner name win).
function renameForSignature(
  containerRename: Map<string, string> | null,
  sig: ApiFunctionSignature,
): Map<string, string> | null {
  return combineRenames(containerRename, null, new Set(sig.typeParameters.map((tp) => tp.name)));
}

type SignatureLists = Pick<ApiInterfaceSymbol, 'callSignatures' | 'constructSignatures' | 'indexSignatures' | 'typeParameters'>;

function classifySignatureLists(
  name: string, oldIf: SignatureLists, newIf: SignatureLists, containerRename: Map<string, string> | null,
): ApiChange[] {
  const changes: ApiChange[] = [];
  // Call / construct / index signatures. These are part of the interface's
  // public shape but live outside properties/methods, so a removed or changed
  // signature would otherwise be a silent patch. Compared as canonical-text
  // multisets: a difference is conservatively major, an identical set a no-op.
  const oldCalls = sortedKeys(oldIf.callSignatures, (s) => signatureKey(s));
  const newCalls = sortedKeys(newIf.callSignatures, (s) => signatureKey(s, renameForSignature(containerRename, s)));
  const newResults = newIf.callSignatures?.[0]?.callResults;
  const lostCall = Object.entries(oldIf.callSignatures?.[0]?.callResults ?? {}).find(([key, before]) => {
    const after = newResults?.[key];
    return after && compareTypeText(before, after)?.newToOld === false;
  });
  if (lostCall || oldCalls.join('\n') !== newCalls.join('\n')) {
    changes.push({
      kind: 'interface-call-signature-changed',
      severity: 'major',
      symbolPath: name,
      message: lostCall
        ? `Call result of '${name}' changed for ${lostCall[0]} from ${lostCall[1]} to ${newResults?.[lostCall[0]]}`
        : `Call signatures of interface '${name}' changed`,
      oldValue: oldCalls.join(' | ') || '(none)',
      newValue: newCalls.join(' | ') || '(none)',
      // Text alone also moves on harmless renames and trailing optional arguments.
      confidence: lostCall ? 'proven' : 'heuristic',
    });
  }

  const oldCtors = sortedKeys(oldIf.constructSignatures, (s) => signatureKey(s));
  const newCtors = sortedKeys(newIf.constructSignatures, (s) => signatureKey(s, renameForSignature(containerRename, s)));
  if (oldCtors.join('\n') !== newCtors.join('\n')) {
    changes.push({
      kind: 'interface-construct-signature-changed',
      severity: 'major',
      symbolPath: name,
      message: `Construct signatures of interface '${name}' changed`,
      oldValue: oldCtors.join(' | ') || '(none)',
      newValue: newCtors.join(' | ') || '(none)',
      confidence: 'heuristic',
    });
  }

  const oldIndex = sortedKeys(oldIf.indexSignatures, (ix) => indexSignatureKey(ix));
  const newIndex = sortedKeys(newIf.indexSignatures, (ix) => indexSignatureKey(ix, containerRename));
  if (oldIndex.join('\n') !== newIndex.join('\n')) {
    // A read through an unchanged key must still fit the old value type.
    // An unmatched or ambiguous key does not establish that direction.
    const lostRead = oldIf.indexSignatures?.some(previous => {
      const sameKey = (ix: ApiIndexSignature) => ix.keyType === previous.keyType;
      const matches = newIf.indexSignatures?.filter(sameKey);
      if (matches?.length !== 1 || oldIf.indexSignatures?.filter(sameKey).length !== 1) return false;
      const next = renameTypeText(matches[0].valueType.text, containerRename);
      return compareTypeText(previous.valueType.text, next, { typeParameters: oldIf.typeParameters })?.newToOld === false;
    });
    changes.push({
      kind: 'index-signature-changed',
      severity: 'major',
      symbolPath: name,
      message: `Index signatures of interface '${name}' changed`,
      oldValue: oldIndex.join(' | ') || '(none)',
      newValue: newIndex.join(' | ') || '(none)',
      confidence: lostRead ? 'proven' : 'heuristic',
    });
  }
  return changes;
}

// A member that left its interface or class for a base the package does not export under a
// name of its own, or came from one. Consumers still see it, but its type there is
// not in the snapshot, so the finding asks for review. The same goes for a member that moved
// into a module augmentation. One that moved out is new to consumers who never loaded that
// file, as with `react/canary`, unless a merged block hides where it was before.
function gradeMovedMembers(
  name: string, changes: ApiChange[],
  oldIf: ApiInterfaceSymbol | ApiClassSymbol, newIf: ApiInterfaceSymbol | ApiClassSymbol,
): ApiChange[] {
  return changes.map((change) => {
    const removed = /^(?:property|interface-method|class-property|class-method)-removed$/.test(change.kind);
    const side = removed ? newIf
      : /^required-(?:property|interface-method|class-property)-added$/.test(change.kind) ? oldIf : undefined;
    const member = change.symbolPath.slice(name.length + 1);
    const instance = !removed || !('constructorSignatures' in oldIf) ||
      ![...oldIf.properties, ...oldIf.methods].some((m) => m.name === member && m.isStatic);
    const origin = instance && side?.augmentedMembers?.includes(member) && (removed || newIf.mergedMembers?.includes(member)) ? 'added by a module augmentation'
      : side?.inheritedMembers?.includes(plainName(member)) ? 'inherited from a base' : undefined;
    if (!origin) return change;
    return { ...change, message: `${change.message} (${removed ? 'now' : 'previously'} ${origin})`, confidence: 'heuristic' };
  });
}

function classifyInterfaceChanges(
  name: string,
  oldIf: ApiInterfaceSymbol,
  newIf: ApiInterfaceSymbol,
  bases?: BaseLookups,
): ApiChange[] {
  const changes: ApiChange[] = [];
  // Container-level rename so a generic-only rewrite (`interface Box<T>` vs
  // `interface Box<S>`) collapses to a no-op for every nested property /
  // method that mentions the parameter.
  const containerRename = buildTypeParamRenameMap(oldIf.typeParameters, newIf.typeParameters);
  const oldProps = new Map(oldIf.properties.map((p) => [p.name, p]));
  const newProps = new Map(newIf.properties.map((p) => [p.name, p]));
  const oldMethods = new Map(oldIf.methods.map((m) => [m.name, m]));
  const newMethods = new Map(newIf.methods.map((m) => [m.name, m]));

  // A member written as a function-typed property on one side and as a method on
  // the other (`f: () => void` <-> `f(): void`) is the same member in a different
  // syntactic form, not a removal plus an unrelated addition. Collect those names
  // so the four remove/add loops skip them and the reconciliation pass below
  // compares them as types instead of emitting two spurious structural majors.
  const crossForm = new Set<string>();
  for (const n of oldProps.keys()) if (newMethods.has(n)) crossForm.add(n);
  for (const n of oldMethods.keys()) if (newProps.has(n)) crossForm.add(n);

  // Removed properties. A member the new interface inherits from a base did not
  // leave the surface, it moved up, and no consumer can tell.
  for (const [propName, prop] of oldProps) {
    if (!newProps.has(propName) && !crossForm.has(propName) && !memberDeclaredByBases(newIf.heritage, propName, bases?.new)) {
      changes.push({
        kind: 'property-removed',
        severity: 'major',
        symbolPath: `${name}.${propName}`,
        message: `Property '${propName}' was removed from interface '${name}'`,
        oldValue: prop.type.text,
      });
    }
  }

  // Added properties
  // Added properties. A member the old interface already inherited was pulled down
  // from a base, not introduced, so nobody is newly obliged to supply it.
  for (const [propName, prop] of newProps) {
    if (!oldProps.has(propName) && !crossForm.has(propName) && !memberDeclaredByBases(oldIf.heritage, propName, bases?.old)) {
      if (!prop.isOptional) {
        changes.push({
          kind: 'required-property-added',
          severity: 'major',
          symbolPath: `${name}.${propName}`,
          message: `Required property '${propName}' was added to interface '${name}'`,
          newValue: prop.type.text,
        });
      } else {
        changes.push({
          kind: 'optional-property-added',
          severity: 'minor',
          symbolPath: `${name}.${propName}`,
          message: `Optional property '${propName}' was added to interface '${name}'`,
          newValue: prop.type.text,
        });
      }
    }
  }

  // Changed properties. Properties sit in an invariant position (read + write),
  // so widening/narrowing alone is *not* relaxed to minor — only a structurally
  // equivalent rewrite (e.g. `readonly T[]` vs `ReadonlyArray<T>`) inside the
  // interface's generic scope is a true no-op. The container `typeParameters`
  // are passed as the variance context so bare generics inside the property
  // type resolve against same-named declarations.
  for (const [propName, oldProp] of oldProps) {
    const newProp = newProps.get(propName);
    if (!newProp) continue;
    // Properties are invariant; an accessor pair can carry a distinct write
    // (setter) type, so compare both the read type and the effective write type.
    const ifaceCtx = { typeParameters: oldIf.typeParameters };
    const bothOptional = oldProp.isOptional && newProp.isOptional;
    const read = invariantTextCompare(
      optionalAware(oldProp.type.text, bothOptional),
      optionalAware(newProp.type.text, bothOptional),
      containerRename,
      ifaceCtx,
      'read',
    );
    const write = invariantTextCompare(
      optionalAware(oldProp.writeType?.text ?? oldProp.type.text, bothOptional),
      optionalAware(newProp.writeType?.text ?? newProp.type.text, bothOptional),
      containerRename,
      ifaceCtx,
      oldProp.isReadonly ? undefined : 'write',
    );
    if (!read.equivalent || !write.equivalent) {
      const describe = (p: ApiInterfaceProperty): string =>
        p.writeType ? `${p.type.text} (set: ${p.writeType.text})` : p.type.text;
      changes.push({
        kind: 'property-type-changed',
        severity: 'major',
        symbolPath: `${name}.${propName}`,
        message: `Property '${propName}' type changed in interface '${name}'${read.note || write.note || ''}`,
        oldValue: describe(oldProp),
        newValue: describe(newProp),
        ...gradedConfidence(!oldProp.writeType && !newProp.writeType &&
          versionLiteralUpdate(oldProp.type.text, newProp.type.text)
          ? 'heuristic' : propTypeConfidence(read, write, true)),
      });
    }
    if (oldProp.isOptional && !newProp.isOptional) {
      changes.push({
        kind: 'interface-property-became-required',
        severity: 'major',
        symbolPath: `${name}.${propName}`,
        message: `Property '${propName}' became required in interface '${name}'`,
      });
    }
    if (!oldProp.isOptional && newProp.isOptional) {
      changes.push({
        kind: 'interface-property-became-optional',
        severity: 'minor',
        symbolPath: `${name}.${propName}`,
        message: `Property '${propName}' became optional in interface '${name}'`,
      });
    }
    if (!oldProp.isReadonly && newProp.isReadonly) {
      changes.push({
        kind: 'interface-property-became-readonly',
        severity: 'major',
        symbolPath: `${name}.${propName}`,
        message: `Property '${propName}' became readonly in interface '${name}'`,
      });
    }
    if (oldProp.isReadonly && !newProp.isReadonly) {
      changes.push({
        kind: 'interface-property-became-mutable',
        severity: 'minor',
        symbolPath: `${name}.${propName}`,
        message: `Property '${propName}' became mutable in interface '${name}'`,
      });
    }
  }

  // Reconcile members that switched between property and method form. A method is
  // normalized to its callable-object text so the two forms compare as types: an
  // equivalent pair (the `f: () => void` <-> `f(): void` refactor) is a no-op, and
  // a genuine difference surfaces as a single property-type-changed rather than the
  // remove + re-add the disjoint property/method maps would otherwise produce.
  const viewOf = (p?: ApiInterfaceProperty, m?: ApiInterfaceMethod) =>
    p
      ? { typeText: p.type.text, writeText: p.writeType?.text, isOptional: p.isOptional, isReadonly: p.isReadonly }
      : { typeText: methodAsPropertyText(m!), writeText: undefined as string | undefined, isOptional: m!.isOptional, isReadonly: false };
  for (const memberName of crossForm) {
    const oldView = viewOf(oldProps.get(memberName), oldMethods.get(memberName));
    const newView = viewOf(newProps.get(memberName), newMethods.get(memberName));
    const ifaceCtx = { typeParameters: oldIf.typeParameters };
    // An optional method is serialized as a bare call signature, while the
    // property can include undefined. Normalize the member, never its result.
    const bothOptional = oldView.isOptional && newView.isOptional;
    const read = invariantTextCompare(
      optionalAware(oldView.typeText, bothOptional),
      optionalAware(newView.typeText, bothOptional),
      containerRename,
      ifaceCtx,
    );
    const write = invariantTextCompare(
      optionalAware(oldView.writeText ?? oldView.typeText, bothOptional),
      optionalAware(newView.writeText ?? newView.typeText, bothOptional),
      containerRename,
      ifaceCtx,
    );
    if (!read.equivalent || !write.equivalent) {
      changes.push({
        kind: 'property-type-changed',
        severity: 'major',
        symbolPath: `${name}.${memberName}`,
        message: `Member '${memberName}' changed between property and method form in '${name}'`,
        oldValue: oldView.typeText,
        newValue: newView.typeText,
        ...gradedConfidence(propTypeConfidence(read, write, true)),
      });
    }
    if (oldView.isOptional && !newView.isOptional) {
      changes.push({
        kind: 'interface-property-became-required',
        severity: 'major',
        symbolPath: `${name}.${memberName}`,
        message: `Member '${memberName}' became required in interface '${name}'`,
      });
    }
    if (!oldView.isOptional && newView.isOptional) {
      changes.push({
        kind: 'interface-property-became-optional',
        severity: 'minor',
        symbolPath: `${name}.${memberName}`,
        message: `Member '${memberName}' became optional in interface '${name}'`,
      });
    }
    if (!oldView.isReadonly && newView.isReadonly) {
      changes.push({
        kind: 'interface-property-became-readonly',
        severity: 'major',
        symbolPath: `${name}.${memberName}`,
        message: `Member '${memberName}' became readonly in interface '${name}'`,
      });
    }
    if (oldView.isReadonly && !newView.isReadonly) {
      changes.push({
        kind: 'interface-property-became-mutable',
        severity: 'minor',
        symbolPath: `${name}.${memberName}`,
        message: `Member '${memberName}' became mutable in interface '${name}'`,
      });
    }
  }

  // Methods (maps built above to compute the cross-form set)
  for (const [methodName] of oldMethods) {
    if (!newMethods.has(methodName) && !crossForm.has(methodName) && !memberDeclaredByBases(newIf.heritage, methodName, bases?.new)) {
      changes.push({
        kind: 'interface-method-removed',
        severity: 'major',
        symbolPath: `${name}.${methodName}`,
        message: `Method '${methodName}' was removed from interface '${name}'`,
      });
    }
  }

  for (const [methodName] of newMethods) {
    if (!oldMethods.has(methodName) && !crossForm.has(methodName) && !memberDeclaredByBases(oldIf.heritage, methodName, bases?.old)) {
      const newMethod = newMethods.get(methodName);
      if (!newMethod) continue;
      changes.push({
        kind: newMethod.isOptional ? 'interface-method-added' : 'required-interface-method-added',
        severity: newMethod.isOptional ? 'minor' : 'major',
        symbolPath: `${name}.${methodName}`,
        message: `${newMethod.isOptional ? 'Optional' : 'Required'} method '${methodName}' was added to interface '${name}'`,
      });
    }
  }

  for (const [methodName, oldMethod] of oldMethods) {
    const newMethod = newMethods.get(methodName);
    if (!newMethod) continue;
    if (newMethod.signatures.length < oldMethod.signatures.length) {
      changes.push({
        kind: 'overload-removed',
        severity: 'major',
        symbolPath: `${name}.${methodName}`,
        message: `Overload was removed from interface method '${methodName}' in '${name}'`,
        oldValue: String(oldMethod.signatures.length),
        newValue: String(newMethod.signatures.length),
      });
    }
    if (newMethod.signatures.length > oldMethod.signatures.length) {
      changes.push({
        kind: 'overload-added',
        severity: 'minor',
        symbolPath: `${name}.${methodName}`,
        message: `Overload was added to interface method '${methodName}' in '${name}'`,
        oldValue: String(oldMethod.signatures.length),
        newValue: String(newMethod.signatures.length),
      });
    }
    // Optionality transitions, mirroring the property loop above. A method that
    // becomes required forces every implementer of the interface to supply it
    // (TS2739); becoming optional only relaxes the contract. The property loop and
    // the cross-form loop both classify this, so a method-shaped member reaching
    // only this loop would otherwise be a silent patch.
    if (oldMethod.isOptional && !newMethod.isOptional) {
      changes.push({
        kind: 'interface-property-became-required',
        severity: 'major',
        symbolPath: `${name}.${methodName}`,
        message: `Method '${methodName}' became required in interface '${name}'`,
      });
    }
    if (!oldMethod.isOptional && newMethod.isOptional) {
      changes.push({
        kind: 'interface-property-became-optional',
        severity: 'minor',
        symbolPath: `${name}.${methodName}`,
        message: `Method '${methodName}' became optional in interface '${name}'`,
      });
    }

    // Same alignment as top-level functions (see alignSignatures). The new side's
    // keys go through the container rename so a pure `interface F<T>` -> `<S>`
    // rewrite still matches its counterpart instead of looking substituted.
    const alignment = alignSignatures(
      oldMethod.signatures.map((s) => signatureParts(s)),
      newMethod.signatures.map((s) => signatureParts(s, renameForSignature(containerRename, s))),
    );
    const rawSigChanges: ApiChange[] = [];
    for (const [oi, ni] of alignment) {
      const oldSig = oldMethod.signatures[oi];
      const newSig = newMethod.signatures[ni];
      if (!oldSig || !newSig) continue;
      rawSigChanges.push(
        ...compareFunctionSignature(
          `${name}.${methodName}`,
          oldSig,
          newSig,
          { old: oldIf.typeParameters, new: newIf.typeParameters },
          containerRename,
          newMethod.signatures.length > 1,
        ),
      );
      rawSigChanges.push(...classifyTypeParamChanges(`${name}.${methodName}`, oldSig.typeParameters, newSig.typeParameters, 'callable'));
    }
    const allSigChanges = demoteShadowedRequiredParam(rawSigChanges, oldMethod.signatures, newMethod.signatures);
    if (allSigChanges.length > 0) {
      changes.push({
        kind: 'interface-method-signature-changed',
        // Wrapper severity mirrors its sub-changes: a method whose only change is
        // a safe param widening / return narrowing must not be forced to major.
        severity: allSigChanges.some((c) => c.severity === 'major') ? 'major' : 'minor',
        symbolPath: `${name}.${methodName}`,
        message: `Method '${methodName}' signature changed in interface '${name}'`,
        ...maybeWrapper(allSigChanges),
      });
      changes.push(...allSigChanges);
    }
  }

  changes.push(...classifySignatureLists(name, oldIf, newIf, containerRename));

  // Heritage (`extends Base, Other`). Inherited members are NOT flattened into
  // `properties`/`methods`, so dropping or swapping a base changes the interface's
  // real shape without moving a single own-member — a silent patch otherwise.
  // See `heritageComparisonKey` for what counts as a difference.
  //
  // Both sides must actually carry the field. It is optional for backward
  // compatibility with snapshots written before it existed, and `diff` is a public
  // export fed by persisted `semver_snapshot` output — reading an absent field as
  // "no bases" would report a removed heritage clause for every interface that has
  // one, on every comparison against such a snapshot.
  if (oldIf.heritage !== undefined && newIf.heritage !== undefined) {
    const oldKey = heritageComparisonKey(oldIf.heritage, null);
    const newKey = heritageComparisonKey(newIf.heritage, containerRename);
    // A base that disappeared takes its inherited members with it, so every
    // consumer reading one breaks. A base that was only ADDED is the case that
    // decides nothing: its members are inherited by readers, and they oblige an
    // implementer or an object-literal builder only if some of them are required,
    // which this clause cannot see. Factoring shared optional knobs into a base is
    // how a library ships that in a minor, so adding stays review-only. A swap
    // drops a spelling and therefore counts as a removal.
    // A base that disappeared takes its inherited members with it, unless it had
    // none: dropping `extends Marker` where `Marker` declares nothing is invisible
    // to every consumer, and the clause text alone cannot tell that from dropping
    // a base that carried the half of the surface nobody else declares.
    const newBases = new Set(newIf.heritage.map((h) => renameTypeText(h, containerRename)));
    const stillProvided = (memberName: string): boolean =>
      newProps.has(memberName) ||
      newMethods.has(memberName) ||
      memberDeclaredByBases(newIf.heritage, memberName, bases?.new);
    // A base that is still listed under the same name but with different type
    // arguments was not dropped, it was re-parameterized, and that moves the types
    // of every member it contributes in a way nothing here can follow. Only a base
    // whose name is gone from the clause entirely gets the member-loss check.
    const newBaseNames = new Set([...newBases].map(heritageBaseName));
    const baseDropped = oldIf.heritage.some((h) => {
      if (newBases.has(h)) return false;
      if (newBaseNames.has(heritageBaseName(h))) return true;
      if (!bases?.old(heritageBaseName(h)) && oldIf.inheritedMembers && (newIf.inheritedMembers || !newIf.heritage?.length)) {
        const own = new Set([...newProps.keys(), ...newMethods.keys()].map(plainName));
        return oldIf.inheritedMembers.some((m) => !own.has(m) && !stillProvided(m) && !newIf.inheritedMembers?.includes(m));
      }
      return droppedBaseLosesMembers(h, bases?.old, stillProvided);
    });
    if (oldKey !== newKey) {
      changes.push({
        kind: 'interface-heritage-changed',
        severity: 'major',
        symbolPath: name,
        message: `Heritage clause of interface '${name}' changed`,
        oldValue: heritageDisplay(oldIf.heritage),
        newValue: heritageDisplay(newIf.heritage),
        // A clause whose type was never printed cannot prove anything: two
        // spellings of one type read as a re-parameterized base.
        confidence:
          baseDropped && ![...oldIf.heritage, ...newIf.heritage].some((h) => h.endsWith(UNPRINTABLE_SUFFIX))
            ? 'proven'
            : 'heuristic',
      });
    }
  }

  for (const field of oldIf.primitiveReads ?? []) {
    if (!field.primitive) continue;
    const extra = newIf.primitiveReads?.find(r => r.name === field.name)?.extra;
    if (!extra) continue;
    const symbolPath = name + '.' + field.name;
    const existing = changes.find(c => c.symbolPath === symbolPath && c.kind === 'property-type-changed');
    if (existing) existing.confidence = 'proven';
    else changes.push({
      kind: 'property-type-changed', severity: 'major', confidence: 'proven', symbolPath,
      message: `Reading '${symbolPath}' as ${field.primitive} can now yield ${extra === 'array' ? 'an array' : 'a function'}`,
    });
  }

  // Generic param changes
  changes.push(...classifyTypeParamChanges(name, oldIf.typeParameters, newIf.typeParameters, 'type'));

  return gradeMovedMembers(name, changes, oldIf, newIf);
}

type ApiClassMethod = ApiClassSymbol['methods'][number];
type ApiClassProperty = ApiClassSymbol['properties'][number];

function groupByName<T extends { name: string }>(items: T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const existing = groups.get(item.name);
    if (existing) {
      existing.push(item);
    } else {
      groups.set(item.name, [item]);
    }
  }
  return groups;
}

function classMethodKey(method: ApiClassMethod): string {
  return `${method.isStatic ? 'static' : 'instance'}:${method.name}`;
}

function classPropertyKey(property: ApiClassProperty): string {
  return `${property.isStatic ? 'static' : 'instance'}:${property.name}`;
}

function classifySingleClassMethodChange(
  className: string,
  oldMethod: ApiClassMethod,
  newMethod: ApiClassMethod,
  classTPs?: { old: ApiTypeParameter[]; new: ApiTypeParameter[] },
  containerRename?: Map<string, string> | null,
): ApiChange[] {
  const changes: ApiChange[] = [];
  const symbolPath = `${className}.${oldMethod.name}`;

  if (newMethod.signatures.length < oldMethod.signatures.length) {
    changes.push({
      kind: 'overload-removed',
      severity: 'major',
      symbolPath,
      message: `Overload was removed from class method '${oldMethod.name}' in '${className}'`,
      oldValue: String(oldMethod.signatures.length),
      newValue: String(newMethod.signatures.length),
    });
  }
  if (newMethod.signatures.length > oldMethod.signatures.length) {
    changes.push({
      kind: 'overload-added',
      severity: 'minor',
      symbolPath,
      message: `Overload was added to class method '${oldMethod.name}' in '${className}'`,
      oldValue: String(oldMethod.signatures.length),
      newValue: String(newMethod.signatures.length),
    });
  }
  // Calling an optional method needs a check first; supplying a required one is only
  // asked of a consumer who implements the class.
  if (oldMethod.isOptional !== undefined && newMethod.isOptional !== undefined && oldMethod.isOptional !== newMethod.isOptional) {
    changes.push({
      kind: newMethod.isOptional ? 'class-method-signature-changed' : 'class-property-became-required',
      severity: 'major',
      symbolPath,
      message: `Method '${oldMethod.name}' became ${newMethod.isOptional ? 'optional' : 'required'} in class '${className}'`,
      confidence: 'heuristic',
    });
  }
  // isStatic checks only fire in the 1:1 name-only shortcut path (classifyClassMethodGroupChanges).
  // In the key-matched path, both sides share the same static/instance key, so isStatic is always equal.
  if (oldMethod.isStatic && !newMethod.isStatic) {
    changes.push({
      kind: 'class-method-became-instance',
      severity: 'major',
      symbolPath,
      message: `Method '${oldMethod.name}' changed from static to instance in class '${className}'`,
    });
  }
  if (!oldMethod.isStatic && newMethod.isStatic) {
    changes.push({
      kind: 'class-method-became-static',
      severity: 'major',
      symbolPath,
      message: `Method '${oldMethod.name}' changed from instance to static in class '${className}'`,
    });
  }

  // Same alignment as top-level functions and interface methods. A plain `.ts`
  // class cannot exercise it -- `getMethods()` returns one implementation node per
  // method, so its overloads arrive merged into a single signature -- but an
  // ambient `declare class` keeps them separate, and that is what every published
  // package ships. axios 1.17.0 grew `AxiosHeaders#toJSON` from one overload to
  // three; index pairing compared the original against `toJSON(asStrings: true)`
  // and reported a narrowed, newly-required parameter.
  const rawSigChanges: ApiChange[] = [];
  for (const [oi, ni] of alignSignatures(
    oldMethod.signatures.map((s) => signatureParts(s)),
    newMethod.signatures.map((s) => signatureParts(s, containerRename ?? null)),
  )) {
    const oldSig = oldMethod.signatures[oi];
    const newSig = newMethod.signatures[ni];
    if (!oldSig || !newSig) continue;
    rawSigChanges.push(
      ...compareFunctionSignature(symbolPath, oldSig, newSig, classTPs, containerRename ?? null, newMethod.signatures.length > 1),
    );
    rawSigChanges.push(...classifyTypeParamChanges(symbolPath, oldSig.typeParameters, newSig.typeParameters, 'callable'));
  }
  const allSigChanges = demoteShadowedRequiredParam(rawSigChanges, oldMethod.signatures, newMethod.signatures);
  if (allSigChanges.length > 0) {
    changes.push({
      kind: 'class-method-signature-changed',
      // Wrapper severity mirrors its sub-changes: a method whose only change is
      // a safe param widening / return narrowing must not be forced to major.
      severity: allSigChanges.some((c) => c.severity === 'major') ? 'major' : 'minor',
      symbolPath,
      message: `Method '${oldMethod.name}' signature changed in class '${className}'`,
      ...maybeWrapper(allSigChanges),
    });
    changes.push(...allSigChanges);
  }

  return changes;
}

function classifySingleClassPropertyChange(
  className: string,
  oldProp: ApiClassProperty,
  newProp: ApiClassProperty,
  classTPs?: { old: ApiTypeParameter[]; new: ApiTypeParameter[] },
  containerRename?: Map<string, string> | null,
): ApiChange[] {
  const changes: ApiChange[] = [];
  const symbolPath = `${className}.${oldProp.name}`;

  // Class properties are invariant (read + write), so only a structurally
  // equivalent rewrite inside the class's generic scope is a no-op. A get/set
  // accessor can carry a distinct write (setter) type, so compare both the read
  // type and the effective write type (which falls back to the read type for
  // plain fields and matched accessors).
  const ctx = classTPs ? { typeParameters: classTPs.old } : undefined;
  const bothOptional = oldProp.isOptional && newProp.isOptional;
  const read = invariantTextCompare(
    optionalAware(oldProp.type.text, bothOptional),
    optionalAware(newProp.type.text, bothOptional),
    containerRename ?? null,
    ctx,
    'read',
  );
  const write = invariantTextCompare(
    optionalAware(oldProp.writeType?.text ?? oldProp.type.text, bothOptional),
    optionalAware(newProp.writeType?.text ?? newProp.type.text, bothOptional),
    containerRename ?? null,
    ctx,
    oldProp.isReadonly ? undefined : 'write',
  );
  if (!read.equivalent || !write.equivalent) {
    const describe = (p: ApiClassProperty): string =>
      p.writeType ? `${p.type.text} (set: ${p.writeType.text})` : p.type.text;
    changes.push({
      kind: 'class-property-type-changed',
      severity: 'major',
      symbolPath,
      message: `Property '${oldProp.name}' type changed in class '${className}'${read.note || write.note || ''}`,
      oldValue: describe(oldProp),
      newValue: describe(newProp),
      ...gradedConfidence(!oldProp.writeType && !newProp.writeType &&
        versionLiteralUpdate(oldProp.type.text, newProp.type.text)
        ? 'heuristic' : propTypeConfidence(read, write, true)),
    });
  }
  // isStatic checks only fire in the 1:1 name-only shortcut path (classifyClassPropertyGroupChanges).
  // In the key-matched path, both sides share the same static/instance key, so isStatic is always equal.
  if (oldProp.isStatic && !newProp.isStatic) {
    changes.push({
      kind: 'class-property-became-instance',
      severity: 'major',
      symbolPath,
      message: `Property '${oldProp.name}' changed from static to instance in class '${className}'`,
    });
  }
  if (!oldProp.isStatic && newProp.isStatic) {
    changes.push({
      kind: 'class-property-became-static',
      severity: 'major',
      symbolPath,
      message: `Property '${oldProp.name}' changed from instance to static in class '${className}'`,
    });
  }
  if (oldProp.isOptional && !newProp.isOptional) {
    changes.push({
      kind: 'class-property-became-required',
      severity: 'major',
      symbolPath,
      message: `Property '${oldProp.name}' became required in class '${className}'`,
      // Review-only for the same reason as `classAddedProperty`: only a consumer
      // structurally re-implementing the class owes this member. The interface
      // counterpart (`interface-property-became-required`) stays proven, because
      // interfaces exist to be implemented.
      confidence: 'heuristic',
    });
  }
  if (!oldProp.isOptional && newProp.isOptional) {
    changes.push({
      kind: 'class-property-became-optional',
      severity: 'minor',
      symbolPath,
      message: `Property '${oldProp.name}' became optional in class '${className}'`,
    });
  }
  if (!oldProp.isReadonly && newProp.isReadonly) {
    changes.push({
      kind: 'class-property-became-readonly',
      severity: 'major',
      symbolPath,
      message: `Property '${oldProp.name}' became readonly in class '${className}'`,
    });
  }
  if (oldProp.isReadonly && !newProp.isReadonly) {
    changes.push({
      kind: 'class-property-became-mutable',
      severity: 'minor',
      symbolPath,
      message: `Property '${oldProp.name}' became mutable in class '${className}'`,
    });
  }

  return changes;
}

// A property that appears on the new side of a class and has no counterpart on
// the old side.
//
// Only an added *required instance* property can oblige anyone, and even then
// only a consumer who re-implements the class structurally (`const x: Cls = {...}`
// or `class Mine implements Cls`). The common shapes — `new Cls(...)` and
// `class Mine extends Cls` — inherit the new member and keep compiling.
//
// Whether anyone can be in that position is a property of the class, not of the
// property being added. A class declaring a private or protected instance member
// is compared nominally: an object literal carrying every public member is still
// rejected, so there is no structural implementer to break and the addition is
// safe. A class without one is exactly an interface for this purpose, and
// `required-property-added` is proven on the interface side.
//
// Measured against a tsc oracle over real releases this rule fired three times.
// `commander` 9.4.1 to 9.5.0 added `Help.showGlobalOptions` and breaks anyone
// writing `implements Help`; `got` 15.0.7 to 15.1.0 and `lru-cache` 11.4.0 to
// 11.5.0 both added one to a class carrying private fields, and no consumer could
// implement either of those to begin with. Grading on the flag separates them.
//
// `isStatic` is checked before optionality: a static member lives on the
// constructor object, so no consumer can be asked to supply it at all. This
// branch is where that check has to happen — the key-matched path below pairs
// static with static, so by the time a property reaches it both sides already
// agree.
function classAddedProperty(
  className: string,
  property: ApiClassProperty,
  structurallyImplementable: boolean,
): ApiChange {
  const additive = property.isStatic || property.isOptional;
  const label = property.isStatic ? 'Static' : property.isOptional ? 'Optional' : 'Required';
  return {
    kind: additive ? 'class-property-added' : 'required-class-property-added',
    severity: additive ? 'minor' : 'major',
    symbolPath: `${className}.${property.name}`,
    message: `${label} property '${property.name}' was added to class '${className}'`,
    ...(additive ? {} : { confidence: structurallyImplementable ? ('proven' as const) : ('heuristic' as const) }),
  };
}

function classifyClassMethodGroupChanges(
  className: string,
  oldGroup: ApiClassMethod[],
  newGroup: ApiClassMethod[],
  classTPs?: { old: ApiTypeParameter[]; new: ApiTypeParameter[] },
  containerRename?: Map<string, string> | null,
): ApiChange[] {
  const changes: ApiChange[] = [];

  if (oldGroup.length === 0) {
    for (const method of newGroup) {
      changes.push({
        kind: 'class-method-added',
        severity: 'minor',
        symbolPath: `${className}.${method.name}`,
        message: `Method '${method.name}' was added to class '${className}'`,
      });
    }
    return changes;
  }

  if (newGroup.length === 0) {
    for (const method of oldGroup) {
      changes.push({
        kind: 'class-method-removed',
        severity: 'major',
        symbolPath: `${className}.${method.name}`,
        message: `Method '${method.name}' was removed from class '${className}'`,
      });
    }
    return changes;
  }

  if (oldGroup.length === 1 && newGroup.length === 1) {
    return classifySingleClassMethodChange(className, oldGroup[0], newGroup[0], classTPs, containerRename);
  }

  const oldByKey = new Map(oldGroup.map((method) => [classMethodKey(method), method]));
  const newByKey = new Map(newGroup.map((method) => [classMethodKey(method), method]));

  for (const [key, oldMethod] of oldByKey) {
    const newMethod = newByKey.get(key);
    if (!newMethod) {
      changes.push({
        kind: 'class-method-removed',
        severity: 'major',
        symbolPath: `${className}.${oldMethod.name}`,
        message: `Method '${oldMethod.name}' was removed from class '${className}'`,
      });
      continue;
    }
    changes.push(...classifySingleClassMethodChange(className, oldMethod, newMethod, classTPs, containerRename));
  }

  for (const [key, newMethod] of newByKey) {
    if (oldByKey.has(key)) continue;
    changes.push({
      kind: 'class-method-added',
      severity: 'minor',
      symbolPath: `${className}.${newMethod.name}`,
      message: `Method '${newMethod.name}' was added to class '${className}'`,
    });
  }

  return changes;
}

function classifyClassPropertyGroupChanges(
  className: string,
  oldGroup: ApiClassProperty[],
  newGroup: ApiClassProperty[],
  structurallyImplementable: boolean,
  classTPs?: { old: ApiTypeParameter[]; new: ApiTypeParameter[] },
  containerRename?: Map<string, string> | null,
): ApiChange[] {
  const changes: ApiChange[] = [];

  if (oldGroup.length === 0) {
    for (const property of newGroup) {
      changes.push(classAddedProperty(className, property, structurallyImplementable));
    }
    return changes;
  }

  if (newGroup.length === 0) {
    for (const property of oldGroup) {
      changes.push({
        kind: 'class-property-removed',
        severity: 'major',
        symbolPath: `${className}.${property.name}`,
        message: `Property '${property.name}' was removed from class '${className}'`,
      });
    }
    return changes;
  }

  if (oldGroup.length === 1 && newGroup.length === 1) {
    return classifySingleClassPropertyChange(className, oldGroup[0], newGroup[0], classTPs, containerRename);
  }

  const oldByKey = new Map(oldGroup.map((property) => [classPropertyKey(property), property]));
  const newByKey = new Map(newGroup.map((property) => [classPropertyKey(property), property]));

  for (const [key, oldProperty] of oldByKey) {
    const newProperty = newByKey.get(key);
    if (!newProperty) {
      changes.push({
        kind: 'class-property-removed',
        severity: 'major',
        symbolPath: `${className}.${oldProperty.name}`,
        message: `Property '${oldProperty.name}' was removed from class '${className}'`,
      });
      continue;
    }
    changes.push(...classifySingleClassPropertyChange(className, oldProperty, newProperty, classTPs, containerRename));
  }

  for (const [key, newProperty] of newByKey) {
    if (oldByKey.has(key)) continue;
    changes.push(classAddedProperty(className, newProperty, structurallyImplementable));
  }

  return changes;
}

function classifyEnumChanges(name: string, oldEnum: ApiEnumSymbol, newEnum: ApiEnumSymbol): ApiChange[] {
  const changes: ApiChange[] = [];
  const oldMembers = new Map(oldEnum.members.map((m) => [m.name, m]));
  const newMembers = new Map(newEnum.members.map((m) => [m.name, m]));

  for (const [memberName] of oldMembers) {
    if (!newMembers.has(memberName)) {
      changes.push({
        kind: 'enum-member-removed',
        severity: 'major',
        symbolPath: `${name}.${memberName}`,
        message: `Enum member '${memberName}' was removed from '${name}'`,
      });
    }
  }

  for (const [memberName] of newMembers) {
    if (!oldMembers.has(memberName)) {
      changes.push({
        kind: 'enum-member-added',
        severity: 'minor',
        symbolPath: `${name}.${memberName}`,
        message: `Enum member '${memberName}' was added to '${name}'`,
      });
    }
  }

  // Value changes (breaking: consumers may compare numeric values)
  for (const [memberName, oldMember] of oldMembers) {
    const newMember = newMembers.get(memberName);
    if (!newMember) continue;
    if (oldMember.value !== newMember.value) {
      changes.push({
        kind: 'enum-member-value-changed',
        severity: 'major',
        symbolPath: `${name}.${memberName}`,
        message: `Enum member '${memberName}' value changed in '${name}'`,
        oldValue: String(oldMember.value),
        newValue: String(newMember.value),
      });
    }
  }

  return changes;
}

// Removals only. An addition is not a claim about where something went.
function demoteRemovals(changes: ApiChange[]): ApiChange[] {
  return changes.map((change) =>
    change.kind === 'class-method-removed' || change.kind === 'class-property-removed'
      ? { ...change, ...gradedConfidence('heuristic') }
      : change,
  );
}

function classifyClassChanges(
  name: string,
  oldCls: ApiClassSymbol,
  newCls: ApiClassSymbol,
  bases?: BaseLookups,
): ApiChange[] {
  const changes: ApiChange[] = [];
  if (oldCls.hasNonPublicMembers === false && newCls.hasNonPublicMembers === true) {
    changes.push({
      kind: 'class-became-nominal',
      severity: 'major',
      symbolPath: name,
      message: `Class '${name}' gained a non-public instance member and can no longer be implemented structurally`,
      // A base may already have made the class nominal.
      confidence: oldCls.heritage?.length ? 'heuristic' : 'proven',
    });
  }
  // `new C()` was open to every consumer, so an abstract class ends all of them.
  const constructible = oldCls.valueExport && !oldCls.constructorUnknown &&
    (oldCls.constructorVisibility ?? 'public') === 'public';
  if (oldCls.isAbstract === false && newCls.isAbstract) {
    changes.push({
      kind: 'class-became-abstract', severity: 'major', symbolPath: name,
      message: `Class '${name}' became abstract and can no longer be constructed`,
      confidence: constructible ? 'proven' : 'heuristic',
    });
  }
  const extendable = oldCls.valueExport && oldCls.constructorVisibility !== 'private';
  const obligations = new Set(oldCls.abstractMembers);
  for (const member of oldCls.abstractMembers ? newCls.abstractMembers ?? [] : []) {
    if (obligations.has(member)) continue;
    changes.push({
      kind: 'class-abstract-member-added', severity: 'major', symbolPath: `${name}.${member}`,
      message: `Subclasses of '${name}' must now implement abstract member '${member}'`,
      confidence: extendable ? 'proven' : 'heuristic',
    });
  }
  for (const isStatic of [false, true]) {
    const visible = (cls: ApiClassSymbol) => (isStatic ? cls.protectedStaticMembers : cls.protectedMembers);
    if (!visible(newCls)) continue;
    const available = new Set([
      ...visible(newCls)!, ...(isStatic ? [] : newCls.inheritedMembers ?? []),
      ...[...newCls.properties, ...newCls.methods].filter((m) => m.isStatic === isStatic).map((m) => plainName(m.name)),
    ]);
    for (const member of visible(oldCls) ?? []) {
      if (available.has(member)) continue;
      changes.push({
        kind: 'class-property-removed', severity: 'major', symbolPath: `${name}.${member}`,
        message: `Protected ${isStatic ? 'static ' : ''}member '${member}' is no longer available to subclasses of '${name}'`,
        // Many packages do not count protected members as public API.
        confidence: 'heuristic',
      });
    }
  }
  // Container generic scope shared by constructor / methods / properties, and
  // the matching alpha-rename so a class-level rename (`class Bag<T>` vs
  // `class Bag<S>`) collapses to a no-op for every nested member that
  // references the parameter.
  const classTPs = { old: oldCls.typeParameters, new: newCls.typeParameters };
  const containerRename = buildTypeParamRenameMap(oldCls.typeParameters, newCls.typeParameters);
  changes.push(...classifySignatureLists(name, oldCls, newCls, containerRename));
  const heritageChange = classHeritageChange(name, oldCls, newCls, containerRename);
  if (heritageChange) changes.push(heritageChange);
  const blindToABase =
    namesAnUnresolvedBase(oldCls, bases?.old) || namesAnUnresolvedBase(newCls, bases?.new);
  const graded = (produced: ApiChange[]) => (blindToABase ? demoteRemovals(produced) : produced);

  // Constructor changes. Skipped entirely when either side's constructor is
  // unknown (no explicit constructor on a class with a heritage clause — see
  // constructorUnknown on ApiClassSymbol / hasHeritageClause in the
  // extractor): comparing a real signature/visibility against a placeholder
  // for an unresolved inherited one produces false diffs, and checking only
  // one side would produce an asymmetric false diff whenever the old and new
  // snapshots differ in whether they could resolve it.
  if (!oldCls.constructorUnknown && !newCls.constructorUnknown) {
    const oldCtors = oldCls.constructorSignatures;
    const newCtors = newCls.constructorSignatures;
    if (newCtors.length < oldCtors.length) {
      changes.push({
        kind: 'overload-removed',
        severity: 'major',
        symbolPath: `${name}.constructor`,
        message: `Constructor overload was removed from '${name}'`,
        oldValue: String(oldCtors.length),
        newValue: String(newCtors.length),
      });
    }
    if (newCtors.length > oldCtors.length) {
      changes.push({
        kind: 'overload-added',
        severity: 'minor',
        symbolPath: `${name}.constructor`,
        message: `Constructor overload was added to '${name}'`,
        oldValue: String(oldCtors.length),
        newValue: String(newCtors.length),
      });
    }
    // Accessibility: a constructor narrowed to `private`/`protected` stops `new
    // ClassName()` from compiling at every external call site, regardless of
    // whether the parameter list itself changed. Missing values (snapshots
    // predating this field, or a class with no explicit constructor and no
    // heritage clause) default to 'public', matching the implicit-constructor
    // semantics above.
    const visibilityRank = { public: 0, protected: 1, private: 2 } as const;
    const oldVisibility = oldCls.constructorVisibility ?? 'public';
    const newVisibility = newCls.constructorVisibility ?? 'public';
    if (visibilityRank[newVisibility] > visibilityRank[oldVisibility]) {
      changes.push({
        kind: 'class-constructor-visibility-narrowed',
        severity: 'major',
        symbolPath: `${name}.constructor`,
        message: `Constructor of class '${name}' visibility narrowed from '${oldVisibility}' to '${newVisibility}'`,
        oldValue: oldVisibility,
        newValue: newVisibility,
      });
    } else if (visibilityRank[newVisibility] < visibilityRank[oldVisibility]) {
      changes.push({
        kind: 'class-constructor-visibility-widened',
        severity: 'minor',
        symbolPath: `${name}.constructor`,
        message: `Constructor of class '${name}' visibility widened from '${oldVisibility}' to '${newVisibility}'`,
        oldValue: oldVisibility,
        newValue: newVisibility,
      });
    }

    const ctorPairCount = Math.min(oldCtors.length, newCtors.length);
    for (let i = 0; i < ctorPairCount; i++) {
      const ctorSubChanges = compareFunctionSignature(`${name}.constructor`, oldCtors[i], newCtors[i], classTPs, containerRename, newCtors.length > 1);
      if (ctorSubChanges.length > 0) {
        const oldCtorParams = oldCtors[i].parameters.map((p) => `${p.name}: ${p.type.text}`).join(', ');
        const newCtorParams = newCtors[i].parameters.map((p) => `${p.name}: ${p.type.text}`).join(', ');
        changes.push({
          kind: 'class-constructor-changed',
          // Wrapper severity mirrors its sub-changes: a constructor whose only
          // change is a safe param widening must not be forced to major.
          severity: ctorSubChanges.some((c) => c.severity === 'major') ? 'major' : 'minor',
          symbolPath: `${name}.constructor`,
          message: `Constructor of class '${name}' changed`,
          oldValue: oldCtorParams,
          newValue: newCtorParams,
          ...maybeWrapper(ctorSubChanges),
        });
        changes.push(...ctorSubChanges);
      }
    }
  }

  // Methods
  const oldMethodGroups = groupByName(oldCls.methods);
  const newMethodGroups = groupByName(newCls.methods);
  const methodNames = new Set([...oldMethodGroups.keys(), ...newMethodGroups.keys()]);
  for (const methodName of methodNames) {
    const oldGroup = oldMethodGroups.get(methodName) ?? [];
    const newGroup = newMethodGroups.get(methodName) ?? [];
    if (movedOntoABase(oldCls, newCls, methodName, oldGroup.length, newGroup.length, bases)) continue;
    changes.push(
      ...graded(classifyClassMethodGroupChanges(name, oldGroup, newGroup, classTPs, containerRename)),
    );
  }

  // Properties
  //
  // Read off the OLD side: the consumer a promoted `required-class-property-added`
  // claims to break is one that already exists, and it could only have written the
  // class down by hand if the class was structural before the release. A class that
  // drops its private member and gains a required property in the same release is
  // implementable on the new side and still breaks nobody, because there was no
  // hand-written implementation to break. The comparison is against `false` rather
  // than a falsy test: a snapshot predating the field leaves it absent, and absent is
  // "unknown", which must not promote.
  const structurallyImplementable = oldCls.hasNonPublicMembers === false;
  const oldPropertyGroups = groupByName(oldCls.properties);
  const newPropertyGroups = groupByName(newCls.properties);
  const propertyNames = new Set([...oldPropertyGroups.keys(), ...newPropertyGroups.keys()]);
  for (const propertyName of propertyNames) {
    const oldGroup = oldPropertyGroups.get(propertyName) ?? [];
    const newGroup = newPropertyGroups.get(propertyName) ?? [];
    if (movedOntoABase(oldCls, newCls, propertyName, oldGroup.length, newGroup.length, bases)) continue;
    changes.push(
      ...graded(
        classifyClassPropertyGroupChanges(
          name,
          oldGroup,
          newGroup,
          structurallyImplementable,
          classTPs,
          containerRename,
        ),
      ),
    );
  }

  // Generic param changes
  changes.push(...classifyTypeParamChanges(name, oldCls.typeParameters, newCls.typeParameters, 'class'));

  return gradeMovedMembers(name, changes, oldCls, newCls);
}

// Synthesize an interface view of a bare object-literal type alias so its
// members can be diffed by the interface logic. Object literals have no `extends`
// clause, so heritage is empty.
function aliasToInterface(ta: ApiTypeAliasSymbol): ApiInterfaceSymbol {
  const m = ta.objectMembers!;
  return {
    kind: 'interface',
    name: ta.name,
    properties: m.properties,
    methods: m.methods,
    typeParameters: ta.typeParameters,
    callSignatures: m.callSignatures,
    constructSignatures: m.constructSignatures,
    indexSignatures: m.indexSignatures,
    heritage: [],
  };
}

function classifyTypeAliasChanges(name: string, oldTA: ApiTypeAliasSymbol, newTA: ApiTypeAliasSymbol): ApiChange[] {
  // When both versions are bare object-literal aliases (`type X = { ... }`), diff
  // them member-by-member like an interface. An added required property then
  // surfaces as a proven `required-property-added` instead of an opaque,
  // review-only `type-alias-changed` (the p-limit `LimitFunction.concurrency`
  // case). classifyInterfaceChanges also classifies the alias's own type
  // parameters, so the generic scope is covered. A non-object alias on either
  // side (union / conditional / mapped / function type) falls through to the
  // conservative whole-text comparison below.
  if (oldTA.objectMembers && newTA.objectMembers) {
    return classifyInterfaceChanges(name, aliasToInterface(oldTA), aliasToInterface(newTA));
  }

  const changes: ApiChange[] = [];
  const tpRename = buildTypeParamRenameMap(oldTA.typeParameters, newTA.typeParameters);

  if (oldTA.type.text !== renameTypeText(newTA.type.text, tpRename)) {
    // Type aliases can appear in both input and output positions (invariant), so
    // we don't relax widening/narrowing to minor — but structurally equivalent
    // texts (e.g. `readonly T[]` vs `ReadonlyArray<T>`) are genuine no-ops. The
    // alpha-rename also collapses pure generic renames (`type X<T> = T` vs
    // `type X<S> = S`) to a no-op before variance probing. The shared
    // type-parameter scope lets variance instantiate bare generics rather than
    // bailing to the conservative major.
    const relation = compareTypeText(
      oldTA.type.text,
      renameTypeText(newTA.type.text, tpRename),
      { typeParameters: oldTA.typeParameters },
    );
    const previous = oldTA.unionPrimitives;
    const addedPrimitive = previous && newTA.unionPrimitives?.find(primitive => !previous.includes(primitive));
    if (!isEquivalent(relation) || addedPrimitive) {
      changes.push({
        kind: 'type-alias-changed',
        severity: 'major',
        symbolPath: name,
        message: addedPrimitive
          ? `Type alias '${name}' now accepts ${addedPrimitive}`
          : `Type alias '${name}' changed${lossNote(relation)}`,
        oldValue: oldTA.type.text,
        newValue: newTA.type.text,
        // A non-object alias text difference. An alias sits in an invariant
        // position, so a resolved non-equivalence breaks one role or the other:
        // a widening breaks whoever reads the alias back into the old type, a
        // narrowing breaks whoever writes it. Only an unresolved probe stays
        // review-only, since a bail proves nothing either way.
        ...gradedConfidence(addedPrimitive || (relation && !(relation.oldToNew && relation.newToOld && !relation.loss?.proven))
          ? 'proven' : 'heuristic'),
      });
    }
  }

  changes.push(...classifyTypeParamChanges(name, oldTA.typeParameters, newTA.typeParameters, 'type'));

  return changes;
}

// A namespace member rewritten as a property of a callable constant can also be assigned,
// so a change that only widens what a call accepts still needs review.
function withRewrite(name: string, before: { ofConstant?: true }, after: { ofConstant?: true }, changes: ApiChange[]): ApiChange[] {
  if (before.ofConstant || !after.ofConstant || !changes.length || changes.some((c) => c.severity === 'major')) return changes;
  return [...changes, { kind: 'variable-type-changed', severity: 'major', symbolPath: name,
    message: `'${name}' is now a property of a constant and its type changed`, confidence: 'heuristic' }];
}

type Writable = { isReadonly?: true; narrowWrite?: string };
function lostWrite(before: Writable, after: Writable): string | undefined {
  if (before.isReadonly) return undefined;
  if (after.isReadonly) return 'became readonly';
  return after.narrowWrite && after.narrowWrite !== before.narrowWrite ? 'no longer accepts every value it returns' : undefined;
}

function classifyVariableChanges(name: string, oldVar: ApiVariableSymbol, newVar: ApiVariableSymbol): ApiChange[] {
  // A closed object can lose optional keys without losing structural
  // assignability. Method calls also depend on the enclosing receiver.
  const losses: string[] = [];
  for (const read of oldVar.objectReads ?? []) {
    if (read.state === 'optional' && newVar.objectKeys && !newVar.objectKeys.includes(read.key)) {
      losses.push(`'${name}.${read.key}' is no longer readable`);
    }
    if (read.state === 'free' && newVar.objectReads?.some(next =>
      next.key === read.key && next.state === 'incompatible')) {
      losses.push(`'${name}.${read.key}' now rejects its receiver`);
    }
  }
  if (losses.length) return [{
    kind: 'variable-type-changed', severity: 'major', confidence: 'proven', symbolPath: name,
    message: losses.join(', '),
    oldValue: oldVar.type.text, newValue: newVar.type.text,
  }];
  const lost = lostWrite(oldVar, newVar);
  if (lost) return [{
    kind: 'variable-type-changed', severity: 'major', symbolPath: name,
    message: `'${name}' ${lost}`,
    oldValue: oldVar.type.text, newValue: `${newVar.isReadonly ? 'readonly ' : ''}${newVar.type.text}`,
    ...gradedConfidence(oldVar.type.text === newVar.type.text
      ? 'heuristic' : typeChangeConfidence(compareTypeText(oldVar.type.text, newVar.type.text), 'invariant')),
  }];
  if (oldVar.type.text === newVar.type.text) {
    return [];
  }

  // Variance is NOT safely relaxed for variables: snapshots don't record
  // const/let/var, `export let` participates in live-binding mutation (an input
  // position), and literal-union narrowing can break consumer comparisons
  // (`x === "busy"` becomes a `never` comparison). Only a structurally equivalent
  // rewrite (e.g. `readonly T[]` vs `ReadonlyArray<T>`) is a true no-op; every
  // other change — including apparent narrowing — stays conservatively major.
  const relation = compareTypeText(oldVar.type.text, newVar.type.text);
  if (isEquivalent(relation)) {
    return [];
  }
  return [{
    kind: 'variable-type-changed',
    severity: 'major',
    symbolPath: name,
    message: `Variable '${name}' type changed${lossNote(relation)}`,
    oldValue: oldVar.type.text,
    newValue: newVar.type.text,
    // A new enum-like key breaks Record<keyof typeof value, ...> even
    // when the new object remains assignable to the old one.
    ...gradedConfidence(gainsConstantKey(oldVar.type.text, newVar.type.text)
      ? 'proven' : versionLiteralUpdate(oldVar.type.text, newVar.type.text)
        ? 'heuristic' : typeChangeConfidence(relation, 'invariant')),
  }];
}
