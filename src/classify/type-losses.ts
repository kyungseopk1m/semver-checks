import { ts } from 'ts-morph';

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

  // A named type reports its own change under its own name.
  const named = (t: ts.Type): boolean =>
    (!!t.aliasSymbol && !isProbeAlias(t.aliasSymbol.name)) || !t.symbol ||
    (!ANONYMOUS.has(t.symbol.name) && !isMethod(t.symbol));
  const objects = (t: ts.Type): ts.Type[] =>
    (t.isUnion() ? t.types : [t]).filter((m) => m.flags & ts.TypeFlags.Object);
  const typeOf = (s: ts.Symbol): ts.Type => checker.getTypeOfSymbolAtLocation(s, at);
  const isReadonly = (s: ts.Symbol): boolean =>
    !!s.declarations?.length &&
    s.declarations.every((d) => !!(ts.getCombinedModifierFlags(d) & ts.ModifierFlags.Readonly));
  const isMethod = (s: ts.Symbol): boolean => !!(s.flags & ts.SymbolFlags.Method);
  const onlyUndefined = (t: ts.Type): boolean => !(t.flags & ~(ts.TypeFlags.Undefined | ts.TypeFlags.Never));

  // The type accepted at one argument position: `undefined` when the signature takes no
  // argument there, `null` when a tuple or generic rest parameter leaves it open.
  function argumentAt(call: ts.Signature, i: number): ts.Type | null | undefined {
    const last = call.parameters[call.parameters.length - 1];
    const declaration = last?.valueDeclaration;
    if (!declaration || !ts.isParameter(declaration) || !declaration.dotDotDotToken || i < call.parameters.length - 1) {
      return call.parameters[i] && typeOf(call.parameters[i]);
    }
    const rest = typeOf(last);
    return checker.isArrayType(rest) ? checker.getTypeArguments(rest as ts.TypeReference)[0] : null;
  }

  // Can a literal of type `t` carry `key`? An index signature covers it as well.
  const covers = (t: ts.Type, key: string): boolean =>
    !!t.getProperty(key) || checker.getIndexInfosOfType(t).some((info) =>
      !(info.keyType.flags & ts.TypeFlags.Number) || String(Number(key)) === key);
  // Members of a discriminated union: a literal written for one is not checked against the other.
  const apart = (one: ts.Type, other: ts.Type): boolean => one.getProperties().some((p) => {
    const match = other.getProperty(p.name);
    if (!match) return false;
    const [x, y] = [typeOf(p), typeOf(match)];
    return x.isLiteral() && y.isLiteral() && x !== y && !checker.isTypeAssignableTo(x, y);
  });

  function reference(t: ts.Type): { target: ts.Type; args: readonly ts.Type[] } | undefined {
    if (!((t as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference)) return undefined;
    return { target: (t as ts.TypeReference).target, args: checker.getTypeArguments(t as ts.TypeReference) };
  }

  function visit(b: ts.Type, a: ts.Type, supplied: boolean, path: string, depth: number): TypeLoss | undefined {
    if (b === a || depth > MAX_DEPTH) return undefined;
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
      const found = visitObject(o, n, news, supplied, path, depth);
      if (found) return found;
    }
    return undefined;
  }

  function visitObject(
    b: ts.Type, a: ts.Type, siblings: ts.Type[], supplied: boolean, path: string, depth: number,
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
        const found = visit(oldRef.args[i], newRef.args[i], supplied, path, depth + 1);
        if (found) return found;
      }
      return undefined;
    }
    if (named(b) || named(a)) return undefined;

    const props = b.getProperties();
    if (props.length > MAX_MEMBERS) return undefined;
    // An empty target is exempt from the excess-property check.
    const accepts = (key: string): boolean =>
      siblings.some((s) => covers(s, key) && !apart(b, s)) || (a.getProperties().length === 0 &&
        !a.getCallSignatures().length && !checker.getIndexInfosOfType(a).length);
    for (const prop of props) {
      if (prop.name.startsWith('__@')) continue;
      const key = path ? `${path}.${prop.name}` : prop.name;
      const next = a.getProperty(prop.name);
      if (!next) {
        if (covers(a, prop.name) || (supplied && accepts(prop.name))) continue;
        const loss = { reason: `'${key}' was removed`, proven: !onlyUndefined(typeOf(prop)) };
        if (loss.proven) return loss;
        review ??= loss;
        continue;
      }
      if (!supplied && !isReadonly(prop) && isReadonly(next)) {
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
      for (let i = 0; i <= Math.max(oldCall.parameters.length, newCall.parameters.length); i++) {
        const oldParam = argumentAt(oldCall, i);
        const newParam = argumentAt(newCall, i);
        if (oldParam === undefined || newParam === null) break;
        if (oldParam === null) continue;
        if (newParam === undefined) {
          if (supplied || onlyUndefined(oldParam)) break;
          return { reason: `'${path || 'the function'}' no longer takes argument ${i + 1}`, proven: true };
        }
        const found = visit(oldParam, newParam, !supplied,
          `${path}(${oldCall.parameters[i]?.name ?? i})`, depth + 1);
        if (found) return found;
      }
      return visit(oldCall.getReturnType(), newCall.getReturnType(), supplied, `${path}()`, depth + 1);
    }
    return undefined;
  }

  // Overloads and generic methods can accept the argument another way.
  function lostArgument(b: ts.Type, a: ts.Type): string | undefined {
    const [oldCall, ...oldRest] = b.getCallSignatures();
    const [newCall, ...newRest] = a.getCallSignatures();
    if (!oldCall || !newCall || oldRest.length || newRest.length) return undefined;
    if (oldCall.typeParameters || newCall.typeParameters) return undefined;
    for (let i = 0; i < Math.max(oldCall.parameters.length, newCall.parameters.length); i++) {
      const before = argumentAt(oldCall, i);
      const after = argumentAt(newCall, i);
      if (before && after && !checker.isTypeAssignableTo(before, after)) return checker.typeToString(before);
    }
    return undefined;
  }

  return visit(before, after, input, '', 0) ?? review;
}
