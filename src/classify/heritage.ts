import type { ApiClassSymbol, ApiInterfaceSymbol } from '../extract/api-snapshot.js';
import type { ApiChange } from '../types.js';
import { UNPRINTABLE_SUFFIX } from '../extract/unprintable.js';
import { renameTypeText } from './type-renames.js';

// Resolve a heritage entry back to the declaration it names, so a clause change can
// ask what the base actually carried. `extends Foo<T>` names `Foo`; a qualified
// `ns.Foo` is looked up under its last segment, and anything the snapshot does not
// hold (a base from another package, or a declaration that is neither an interface
// nor a class) resolves to undefined.
//
// A class is a base like any other: `interface I extends SomeClass` is legal, and so
// is hoisting a member onto a base class. Resolving only interfaces made both of
// those unreadable, and the two callers below fail in opposite directions when a
// base does not resolve — one counts the members as lost, the other counts them as
// never declared — so the same refactor read as a proven break through whichever
// caller saw it.
type BaseDeclaration = ApiInterfaceSymbol | ApiClassSymbol;
type BaseLookup = (name: string) => BaseDeclaration | undefined;

// The members a base contributes to something that extends it. A class contributes
// its instance members only: statics live on the constructor object and are not
// inherited into the instance type an interface extending it gets.
// An inherited name is stored as the compiler knows it, an own one as it is written:
// `x-id` against `"x-id"` or `['x-id']`.
export function plainName(name: string): string {
  const quoted = /^\[?((["']).*\2)\]?$/.exec(name)?.[1];
  if (!quoted) return name;
  try {
    return JSON.parse(quoted);
  } catch {
    return quoted.slice(1, -1).replace(/\\(.)/g, '$1');
  }
}

function baseMemberNames(base: BaseDeclaration): string[] {
  if (base.kind === 'interface') return [...base.properties.map((p) => p.name), ...base.methods.map((m) => m.name)];
  return [
    ...base.properties.filter((p) => !p.isStatic).map((p) => p.name),
    ...base.methods.filter((m) => !m.isStatic).map((m) => m.name),
  ];
}
export interface BaseLookups {
  old: BaseLookup;
  new: BaseLookup;
}

export function heritageBaseName(heritage: string): string {
  const bare = heritage.replace(UNPRINTABLE_SUFFIX, '').split('<')[0].trim();
  const segments = bare.split('.');
  return segments[segments.length - 1];
}

// Does dropping this base actually take something with it? A base with no members
// carries nothing, and a base whose members the interface now declares itself (or
// inherits from a base it kept) has been inlined rather than lost. Either way no
// consumer can tell. A base the snapshot does not hold answers `true`: not having
// looked is not evidence that nothing left.
export function droppedBaseLosesMembers(
  heritage: string,
  lookup: BaseLookup | undefined,
  stillProvided: (memberName: string) => boolean,
  seen: Set<string> = new Set(),
): boolean {
  const baseName = heritageBaseName(heritage);
  if (seen.has(baseName)) return false;
  seen.add(baseName);
  const base = lookup?.(baseName);
  if (!base) return true;
  // Call, construct and index signatures cannot be checked by name, so a base
  // carrying any of them counts as a loss. On a class the only one of the three that
  // can exist is an index signature, and a snapshot predating that flag does not know
  // whether it had one, which is the "not having looked" case and counts as a loss
  // for the same reason an unresolvable base does.
  if (
    base.kind === 'interface'
      ? (base.callSignatures?.length ?? 0) > 0 ||
        (base.constructSignatures?.length ?? 0) > 0 ||
        (base.indexSignatures?.length ?? 0) > 0
      : base.hasIndexSignature !== false
  ) {
    return true;
  }
  for (const memberName of baseMemberNames(base)) if (!stillProvided(memberName)) return true;
  for (const bh of base.heritage ?? []) if (droppedBaseLosesMembers(bh, lookup, stillProvided, seen)) return true;
  return false;
}

// Is `memberName` declared by one of these bases, or by one of theirs? Inherited
// members are deliberately not flattened into `properties`/`methods`, so a member
// that moved between an interface and a base reads here as a removal on one side
// and an addition on the other while the consumer sees neither. Resolving the
// bases is what tells a move from a real change. A base the snapshot does not
// hold answers `false`: not having looked is not evidence that the member left.
export function memberDeclaredByBases(
  heritage: string[] | undefined,
  memberName: string,
  lookup: BaseLookup | undefined,
  seen: Set<string> = new Set(),
): boolean {
  for (const h of heritage ?? []) {
    const baseName = heritageBaseName(h);
    if (seen.has(baseName)) continue;
    seen.add(baseName);
    const base = lookup?.(baseName);
    if (!base) continue;
    if (baseMemberNames(base).includes(memberName)) return true;
    if (memberDeclaredByBases(base.heritage, memberName, lookup, seen)) return true;
  }
  return false;
}

// Heritage clause text arrives canonical: the extractor resolves it through the
// checker rather than slicing source, so author formatting and the equivalent
// spellings of a type are already gone and no text rewriting belongs here. What is
// left is what only a list of bases needs. Bases are compared as a set, because
// listing one twice is the same shape as listing it once and a pure reorder of
// independent bases changes nothing, and the new side is alpha-renamed onto the old
// container's scope so `C<T> extends Base<T>` and `C<S> extends Base<S>` agree.
export function heritageComparisonKey(list: string[], rename: Map<string, string> | null): string {
  return [...new Set(list.map((h) => renameTypeText(h, rename)))].sort().join(', ');
}

export function heritageDisplay(list: string[]): string {
  return list.join(', ') || '(none)';
}

// A class member that one side no longer declares, but one of that side's bases
// does. Hoisting a member onto a base leaves every consumer compiling, and the
// interface path has resolved bases for exactly this since inherited members are
// deliberately not flattened; the class path was reading the same refactor as a
// removal on one side and an addition on the other.
//
// `jose` 6.2.10 is what this costs in practice: `SignJWT` moved to
// `extends SignJWT_base` where the base's instance type is the `ProduceJWT`
// interface it used to implement, and a patch release came back with 42 `proven`
// breaks against a consumer that compiles fine on both sides. The mixin spelling
// is not special — the checker resolves it to the interface name like any other
// base, and a plain `extends Base` broke the same way.
export function movedOntoABase(
  oldCls: ApiClassSymbol,
  newCls: ApiClassSymbol,
  memberName: string,
  oldCount: number,
  newCount: number,
  bases: BaseLookups | undefined,
): boolean {
  if (newCount === 0) return memberDeclaredByBases(newCls.heritage, memberName, bases?.new);
  if (oldCount === 0) return memberDeclaredByBases(oldCls.heritage, memberName, bases?.old);
  return false;
}

// Whether either side names a base the snapshot does not hold. A subpath entry is
// often one symbol wide — `jose`'s `./jwt/sign` exports `SignJWT` and nothing else,
// while the base it extends lives in `./types` — so the members a base carries are
// simply not visible from there. Reporting them as removed turns "we could not
// look" into "it left", which is the one thing a `proven` grade must never do.
// The finding still surfaces for review; only the claim that it is certain goes.
export function namesAnUnresolvedBase(cls: ApiClassSymbol, lookup: BaseLookup | undefined): boolean {
  return (cls.heritage ?? []).some((h) => !lookup?.(heritageBaseName(h)));
}

// A different base may still provide exactly the same surface. Only promote
// a missing public instance name when both sides are known.
export function classHeritageChange(
  name: string,
  before: ApiClassSymbol,
  after: ApiClassSymbol,
  rename: Map<string, string> | null,
): ApiChange | undefined {
  if (!before.heritage || !after.heritage) return;
  if (heritageComparisonKey(before.heritage, null) === heritageComparisonKey(after.heritage, rename)) return;

  // A published declaration can lack dependencies installed locally. Compare
  // the identical bare base only across a resolution gap. If both resolve,
  // changing the default type argument is still observable.
  if (before.implicitBase && before.implicitBase === after.implicitBase &&
      (before.inheritedMembers === undefined) !== (after.inheritedMembers === undefined)) {
    const [missing, resolved] = before.inheritedMembers === undefined ? [before, after] : [after, before];
    if (missing.heritage?.[0] === before.implicitBase &&
        resolved.heritage?.[0]?.startsWith(before.implicitBase + '<')) return;
  }

  const known = !after.heritage.length || after.inheritedMembers !== undefined;
  const available = new Set([...baseMemberNames(after), ...(after.inheritedMembers ?? [])].map(plainName));
  const lost = known ? before.inheritedMembers?.filter((key) => !available.has(plainName(key))) : undefined;
  const sample = lost?.slice(0, 8).join(', ');
  const remaining = lost && lost.length > 8 ? ` (+${lost.length - 8} more)` : '';
  const proven = !!lost?.length && after.hasIndexSignature === false &&
    ![...before.heritage, ...after.heritage].some((h) => h.endsWith(UNPRINTABLE_SUFFIX));
  return {
    kind: 'class-heritage-changed',
    severity: 'major',
    symbolPath: name,
    oldValue: heritageDisplay(before.heritage),
    newValue: heritageDisplay(after.heritage),
    message: `Base class of '${name}' changed` + (sample ? `. Missing inherited members: ${sample}${remaining}` : ''),
    confidence: proven ? 'proven' : 'heuristic',
  };
}
