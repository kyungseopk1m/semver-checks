import { ts } from 'ts-morph';
import { isReadonlySymbol } from '../extract/property-reads.js';

// Assignability in either direction says nothing about three things a consumer can
// still lose: an optional key (`r.a` and a literal carrying `a` stop compiling), a
// writable property, and an argument type a method used to take, because methods
// compare bivariantly. This walks two types the probe already resolved and reports
// the first of those it finds.
export interface TypeLoss {
  reason: string;
  // A dropped key or argument type stops a concrete expression from compiling.
  // A property that became readonly breaks only consumers that write it.
  proven: boolean;
}

const MAX_DEPTH = 6;
const MAX_MEMBERS = 512;
const ANONYMOUS = new Set(['__type', '__object', '__function']);

// `input` marks a position the consumer supplies (a parameter): it never reads the
// value back, so only a key that a fresh literal may no longer carry matters there.
export function findTypeLoss(
  checker: ts.TypeChecker,
  before: ts.Type,
  after: ts.Type,
  at: ts.Node,
  input: boolean,
  isProbeAlias: (name: string) => boolean,
): TypeLoss | undefined {
  let review: TypeLoss | undefined;
  const seen = new Set<string>();

  // A named type reports its own change under its own name. `Readonly` has none to report.
  const named = (t: ts.Type): boolean =>
    (!!t.aliasSymbol && t.aliasSymbol.name !== 'Readonly' && !isProbeAlias(t.aliasSymbol.name)) || !t.symbol ||
    (!ANONYMOUS.has(t.symbol.name) && !isMethod(t.symbol));
  const objects = (t: ts.Type): ts.Type[] =>
    (t.isUnion() ? t.types : [t]).filter((m) => m.flags & ts.TypeFlags.Object);
  const typeOf = (s: ts.Symbol): ts.Type => checker.getTypeOfSymbolAtLocation(s, at);
  const isMethod = (s: ts.Symbol): boolean => !!(s.flags & ts.SymbolFlags.Method);
  const onlyUndefined = (t: ts.Type): boolean => !(t.flags & ~(ts.TypeFlags.Undefined | ts.TypeFlags.Never));

  const literals = (t: ts.Type): ts.Type[] | undefined => {
    const types = t.isUnion() ? t.types : [t];
    return types.every((m) => m.flags & ts.TypeFlags.Unit) ? types : undefined;
  };

  function restOf(call: ts.Signature): ts.Type | undefined {
    const last = call.parameters[call.parameters.length - 1];
    const declaration = last?.valueDeclaration;
    return declaration && ts.isParameter(declaration) && declaration.dotDotDotToken ? typeOf(last) : undefined;
  }
  // A readonly list can be spread into a call that takes a mutable one, but not assigned
  // to it, so that pair says nothing about the arguments.
  function comparableLists(before: ts.Type, after: ts.Type): boolean {
    const [from, to] = [before, after].map((t) => (t.isUnion() ? t.types : [t]));
    const isReadonly = (t: ts.Type): boolean => (checker.isTupleType(t)
      ? ((t as ts.TypeReference).target as ts.TupleType).readonly : t.symbol?.name === 'ReadonlyArray');
    return [...from, ...to].every((t) => checker.isTupleType(t) || checker.isArrayType(t)) &&
      !(from.some(isReadonly) && !to.every(isReadonly));
  }
  // One past the last parameter, where a rest parameter still accepts an argument.
  const positions = (...calls: ts.Signature[]): number => 1 + Math.max(...calls.map((call) => call.parameters.length));

  // The types accepted at one argument position, one per member of a rest parameter
  // that is a union of tuples: empty when the signature takes no argument there, `null`
  // when a generic rest parameter or the open part of a tuple leaves it undecided.
  function argumentsAt(call: ts.Signature, i: number): ts.Type[] | null {
    const last = call.parameters.length - 1;
    const rest = restOf(call);
    if (!rest || i < last) return call.parameters[i] ? [typeOf(call.parameters[i])] : [];
    const accepted: ts.Type[] = [];
    for (const list of rest.isUnion() ? rest.types : [rest]) {
      const args = checker.isArrayType(list) || checker.isTupleType(list) ? checker.getTypeArguments(list as ts.TypeReference) : null;
      if (!args) return null;
      if (checker.isArrayType(list)) { accepted.push(args[0]); continue; }
      const flags = ((list as ts.TypeReference).target as ts.TupleType).elementFlags;
      const open = flags.findIndex((f) => f & ts.ElementFlags.Variable);
      const at = i - last;
      if (open < 0 || at < open) { if (args[at]) accepted.push(args[at]); }
      else return null;
    }
    return accepted;
  }
  // The compiler splits an argument over several tuples only when it is a union of literals.
  const accepts = (types: ts.Type[], argument: ts.Type): boolean =>
    types.some((t) => checker.isTypeAssignableTo(argument, t)) ||
    (argument.isUnion() && !!literals(argument) && argument.types.every((t) => types.some((x) => checker.isTypeAssignableTo(t, x))));

  // Can a literal of type `t` carry `key`? An index signature covers it as well.
  const covers = (t: ts.Type, key: string): boolean =>
    !!t.getProperty(key) || checker.getIndexInfosOfType(t).some(({ keyType }) =>
      keyType.flags & ts.TypeFlags.Number
        ? String(Number(key)) === key
        : checker.isTypeAssignableTo(checker.getStringLiteralType(key), keyType));
  // Members of a discriminated union: a literal written for one is not checked against the other.
  const apart = (one: ts.Type, other: ts.Type): boolean => one.getProperties().some((p) => {
    const match = other.getProperty(p.name);
    const mine = literals(typeOf(p));
    const theirs = match && literals(typeOf(match));
    return !!mine && !!theirs && !mine.some((x) => theirs.some((y) => checker.isTypeAssignableTo(x, y)));
  });

  function reference(t: ts.Type): { target: ts.Type; args: readonly ts.Type[] } | undefined {
    if (!((t as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference)) return undefined;
    return { target: (t as ts.TypeReference).target, args: checker.getTypeArguments(t as ts.TypeReference) };
  }

  // What the consumer hands over: a literal written in place is checked for excess keys,
  // the result of a callback or the value of a promise is not. In a union, another member
  // can still take the literal.
  type Supplied = false | 'literal' | 'value';

  function visit(b: ts.Type, a: ts.Type, supplied: Supplied, path: string, depth: number): TypeLoss | undefined {
    if (b === a || depth > MAX_DEPTH) return undefined;
    const members = (a.isUnion() ? a.types : [a]).filter((t) =>
      t.flags & (ts.TypeFlags.StructuredOrInstantiable | ts.TypeFlags.NonPrimitive));
    const olds = objects(b);
    const news = objects(a);
    const pairs: Array<[ts.Type, ts.Type]> = [];
    if (olds.length === 1 && news.length === 1) pairs.push([olds[0], news[0]]);
    else {
      for (const o of olds) {
        const same = news.filter((n) => checker.isTypeAssignableTo(o, n) && checker.isTypeAssignableTo(n, o));
        if (same.length === 1) pairs.push([o, same[0]]);
      }
    }
    for (const [o, n] of pairs) {
      const found = visitObject(o, n, members,
        supplied && members.some((m) => m !== n && !apart(o, m)) ? 'value' : supplied, path, depth);
      if (found) return found;
    }
    return undefined;
  }

  function visitObject(
    b: ts.Type, a: ts.Type, siblings: ts.Type[], supplied: Supplied, path: string, depth: number,
  ): TypeLoss | undefined {
    if (b === a) return undefined;
    const pair = `${(b as { id?: number }).id}:${(a as { id?: number }).id}:${supplied}`;
    if (seen.has(pair)) return undefined;
    seen.add(pair);

    const oldRef = reference(b);
    const newRef = reference(a);
    if (oldRef && newRef) {
      if (oldRef.target !== newRef.target) return undefined;
      for (let i = 0; i < Math.min(oldRef.args.length, newRef.args.length); i++) {
        const found = visit(oldRef.args[i], newRef.args[i],
          supplied && !checker.isArrayType(b) && !checker.isTupleType(b) ? 'value' : supplied, path, depth + 1);
        if (found) return found;
      }
      return undefined;
    }
    if (named(b) || named(a)) return undefined;

    const props = b.getProperties();
    if (props.length > MAX_MEMBERS) return undefined;
    // An empty target is exempt from the excess-property check.
    const allowed = (key: string): boolean =>
      siblings.some((s) => covers(s, key) && !apart(b, s)) || (a.getProperties().length === 0 &&
        !a.getCallSignatures().length && !checker.getIndexInfosOfType(a).length);
    for (const prop of props) {
      if (prop.name.startsWith('__@')) continue;
      const key = path ? `${path}.${prop.name}` : prop.name;
      const next = a.getProperty(prop.name);
      if (!next) {
        if (covers(a, prop.name) || (supplied && allowed(prop.name))) continue;
        const loss = { reason: `'${key}' was removed`, proven: supplied !== 'value' && !onlyUndefined(typeOf(prop)) };
        if (loss.proven) return loss;
        review ??= loss;
        continue;
      }
      if (!supplied && !isReadonlySymbol(prop) && isReadonlySymbol(next)) {
        review ??= { reason: `'${key}' became readonly`, proven: false };
      }
      const oldType = checker.getNonNullableType(typeOf(prop));
      const newType = checker.getNonNullableType(typeOf(next));
      if (!supplied && (isMethod(prop) || isMethod(next))) {
        const lost = lostArgument(oldType, newType);
        if (lost) return { reason: `'${key}' no longer accepts ${lost}`, proven: true };
      }
      const found = visit(oldType, newType, supplied, key, depth + 1);
      if (found) return found;
    }

    const [oldCall, ...oldRest] = b.getCallSignatures();
    const [newCall, ...newRest] = a.getCallSignatures();
    if (oldCall && newCall && !oldRest.length && !newRest.length && !oldCall.typeParameters && !newCall.typeParameters) {
      for (let i = 0; i < positions(oldCall, newCall); i++) {
        const oldParams = argumentsAt(oldCall, i);
        const newParams = argumentsAt(newCall, i);
        if (!oldParams?.length || !newParams) break;
        if (!newParams.length) {
          if (supplied || oldParams.every(onlyUndefined)) break;
          return { reason: `'${path || 'the function'}' no longer takes argument ${i + 1}`, proven: true };
        }
        if (oldParams.length > 1 || newParams.length > 1) continue;
        const found = visit(oldParams[0], newParams[0], supplied ? false : 'literal',
          `${path}(${oldCall.parameters[i]?.name ?? i})`, depth + 1);
        if (found) return found;
      }
      return visit(oldCall.getReturnType(), newCall.getReturnType(), supplied && 'value', `${path}()`, depth + 1);
    }
    return undefined;
  }

  // Overloads and generic methods can accept the argument another way.
  function lostArgument(b: ts.Type, a: ts.Type): string | undefined {
    const [oldCall, ...oldRest] = b.getCallSignatures();
    const [newCall, ...newRest] = a.getCallSignatures();
    if (!oldCall || !newCall || oldRest.length || newRest.length) return undefined;
    if (oldCall.typeParameters || newCall.typeParameters) return undefined;
    // Position by position, a lost combination such as `[string, number]` does not show.
    const [oldList, newList] = [restOf(oldCall), restOf(newCall)];
    if (oldList && newList && oldCall.parameters.length === newCall.parameters.length &&
        comparableLists(oldList, newList) && !checker.isTypeAssignableTo(oldList, newList)) {
      return checker.typeToString(oldList);
    }
    for (let i = 0; i < positions(oldCall, newCall); i++) {
      const before = argumentsAt(oldCall, i);
      const after = argumentsAt(newCall, i);
      if (!before?.length || !after?.length) return undefined;
      const lost = before.find((t) => !accepts(after, t));
      if (lost) return checker.typeToString(lost);
    }
    return undefined;
  }

  return visit(before, after, input && 'literal', '', 0) ?? review;
}
