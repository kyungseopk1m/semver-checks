import { Project, SyntaxKind, ts, type Node, type Type } from 'ts-morph';
import { UNPRINTABLE_SUFFIX } from './unprintable.js';
import type { SerializedType } from './api-snapshot.js';

// Reused across the whole extraction: creating a printer per node is pure overhead.
const TYPE_NODE_PRINTER = ts.createPrinter({ removeComments: true });

function printTypeNode(node: Node): string {
  return TYPE_NODE_PRINTER.printNode(ts.EmitHint.Unspecified, node.compilerNode, node.getSourceFile().compilerNode);
}

// Strip import("..."). prefixes emitted by ts-morph when a type originates from
// another file. Two snapshots extracted from different directories produce
// different absolute paths inside import("..."), causing false positive diffs.
export function normalizeTypeText(text: string): string {
  return canonicalizeTypeText(
    text
      .replace(/import\("[^"]*"\)\./g, '')
      .replace(/\s+/g, ' ')
      .trim(),
  );
}

function canonicalizeTypeText(text: string): string {
  const trimmed = stripOuterParens(text);

  const unionParts = splitTopLevel(trimmed, '|');
  if (unionParts.length > 1 && canNormalizeBinaryParts(unionParts)) {
    return unionParts.map(canonicalizeBinaryMember).sort().join(' | ');
  }

  const intersectionParts = splitTopLevel(trimmed, '&');
  if (intersectionParts.length > 1 && canNormalizeBinaryParts(intersectionParts)) {
    return intersectionParts.map(canonicalizeBinaryMember).sort().join(' & ');
  }

  return trimmed;
}

// Canonicalize one member of a union/intersection. A function or constructor type
// member MUST keep its parentheses: `=>` binds looser than `|`/`&` on its right, so
// an unparenthesized `((a) => X) & ((b) => Y)` would re-serialize to
// `(a) => X & (b) => Y`, which re-parses as `(a) => (X & (b) => Y)` — a single
// function returning an intersection, a different type. `stripOuterParens` (inside
// the recursive call) drops those parens, so re-add them for arrow-typed members.
function canonicalizeBinaryMember(part: string): string {
  const canonical = canonicalizeTypeText(part);
  return hasTopLevelArrow(canonical) ? `(${canonical})` : canonical;
}

// True when `text` has a `=>` at bracket depth 0 — i.e. it is itself a function or
// constructor type, not one that merely contains an arrow nested inside `{}`/`<>`/`()`.
function hasTopLevelArrow(text: string): boolean {
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let depthAngle = 0;
  let inString: '"' | '\'' | '`' | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const prev = i > 0 ? text[i - 1] : '';
    if (inString) {
      if (ch === inString && prev !== '\\') inString = null;
      continue;
    }
    if (ch === '"' || ch === '\'' || ch === '`') {
      inString = ch;
      continue;
    }
    // The `>` of an arrow follows `=` and closes no `<`, so check it before
    // treating `>` as a generic close.
    if (ch === '>' && prev === '=') {
      if (depthParen === 0 && depthBrace === 0 && depthBracket === 0 && depthAngle === 0) return true;
      continue;
    }
    if (ch === '(') depthParen++;
    else if (ch === ')') depthParen--;
    else if (ch === '{') depthBrace++;
    else if (ch === '}') depthBrace--;
    else if (ch === '[') depthBracket++;
    else if (ch === ']') depthBracket--;
    else if (ch === '<') depthAngle++;
    else if (ch === '>') depthAngle = Math.max(0, depthAngle - 1);
  }
  return false;
}

function canNormalizeBinaryParts(parts: string[]): boolean {
  return parts.every((part) => isAtomicTypePart(stripOuterParens(part)));
}

function isAtomicTypePart(text: string): boolean {
  return splitTopLevel(text, '|').length === 1 && splitTopLevel(text, '&').length === 1;
}

function stripOuterParens(text: string): string {
  let current = text.trim();

  while (current.startsWith('(') && current.endsWith(')') && hasWrappingParens(current)) {
    current = current.slice(1, -1).trim();
  }

  return current;
}

function hasWrappingParens(text: string): boolean {
  let depth = 0;
  let inString: '"' | '\'' | '`' | null = null;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const prev = i > 0 ? text[i - 1] : '';

    if (inString) {
      if (ch === inString && prev !== '\\') inString = null;
      continue;
    }

    if (ch === '"' || ch === '\'' || ch === '`') {
      inString = ch;
      continue;
    }

    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (depth === 0 && i < text.length - 1) return false;
  }

  return depth === 0;
}

function splitTopLevel(text: string, delimiter: '|' | '&'): string[] {
  const parts: string[] = [];
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let depthAngle = 0;
  let inString: '"' | '\'' | '`' | null = null;
  let current = '';

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const prev = i > 0 ? text[i - 1] : '';

    if (inString) {
      current += ch;
      if (ch === inString && prev !== '\\') {
        inString = null;
      }
      continue;
    }

    if (ch === '"' || ch === '\'' || ch === '`') {
      inString = ch;
      current += ch;
      continue;
    }

    if (ch === '(') depthParen++;
    else if (ch === ')') depthParen--;
    else if (ch === '{') depthBrace++;
    else if (ch === '}') depthBrace--;
    else if (ch === '[') depthBracket++;
    else if (ch === ']') depthBracket--;
    else if (ch === '<') depthAngle++;
    else if (ch === '>') depthAngle = Math.max(0, depthAngle - 1);

    if (
      ch === delimiter &&
      depthParen === 0 &&
      depthBrace === 0 &&
      depthBracket === 0 &&
      depthAngle === 0
    ) {
      parts.push(current.trim());
      current = '';
      continue;
    }

    current += ch;
  }

  if (current.length > 0) {
    parts.push(current.trim());
  }

  return parts;
}

// EDGE-4: Pass contextNode to getText() so types are resolved relative to the
// declaration's file, not an absolute tmp path. This prevents false positives
// when comparing git-ref snapshots (in /tmp) vs local paths.
//
// Unresolved symbols (a missing import, an undeclared name) make TypeScript
// collapse the type to the intrinsic `error` type, which `getText()` renders as
// `any`. Two structurally different unresolved types (`M | string` vs
// `M | number`) would then both serialize to a text containing `any` and
// compare as a no-op, silently hiding a breaking change. This happens both at
// the top level (`intrinsicName === 'error'`) and *nested* inside a wrapper
// (`Array<M | string>`, `{ a: M | string }`, `<T extends M | string>`) where the
// outer type is a normal array/object/function but the collapsed `any` still
// leaks into the text. In either case we fall back to the *source* annotation
// text so the two stay distinguishable (conservative: a real change surfaces as
// major; an identical unresolved type stays a no-op). A genuine `any` is present
// in the source too, so explicit-`any` types are untouched. Inferred positions
// have no annotation node, so an unresolved inferred type still degrades to
// `any` — a separate, narrower gap tracked for a follow-up.
// In-memory project for cheap structural probes of a serialized type text.
let probeProject: Project | undefined;
function getProbeProject(): Project {
  if (!probeProject) {
    probeProject = new Project({
      useInMemoryFileSystem: true,
      compilerOptions: { noEmit: true, skipLibCheck: true },
    });
  }
  return probeProject;
}

// Counts `any` *type* keyword nodes in a serialized type text. Parsing (rather
// than a text scan) is required so that an object-type property *named* `any`
// (`{ any: M | string }`) is not counted — only an `AnyKeyword` type node is.
// `serializeType` compares the count in the computed text against the source:
// an unresolved symbol only ever *adds* `any` (it collapses `M | string` to
// `any` but leaves genuine `any`s in place), so a higher count in the computed
// text signals a collapse. A plain boolean "mentions any" check is not enough —
// it is suppressed when the source already has an unrelated genuine `any` field
// (`{ ok: any; x: M | string }`), letting the collapsed field slip through.
function countAnyKeywords(text: string): number {
  const sourceFile = getProbeProject().createSourceFile('__sc_any_probe__.ts', `type __sc_a = (${text});`, {
    overwrite: true,
  });
  try {
    return sourceFile.getDescendantsOfKind(SyntaxKind.AnyKeyword).length;
  } finally {
    getProbeProject().removeSourceFile(sourceFile);
  }
}

// How many node-factory calls one type print may make. getText() can exhaust the
// heap in a single call, and no length check inside the checker stops it: the
// checker caches each printed subtree on the enclosing declaration and deep-copies
// it on every reuse before any length check runs, so a type that refers to itself
// twice per level (pino 10.4's ParseLogFnArgs, type-fest's ConditionalPickDeep) is
// copied out exponentially. Every node the printer builds or copies goes through
// `ts.factory`, so counting those calls bounds the work and the memory alike.
// Measured on one release of each of the 24 gate-corpus packages plus type-fest
// 5.9/5.10: the largest print that came out whole took 3,083 calls (valibot), and
// the smallest print that went past the checker's own NoTruncation ceiling (1e6
// characters, past which elided parts come out as `any`) took 471,145. The budget
// sits between the two, far enough above the first that ordinary types print
// exactly as before, and low enough that type-fest stops paying for 1.5 MB prints
// it could never compare.
const PRINT_NODE_BUDGET = 200_000;

class PrintBudgetExceeded extends Error {}

// Calls left for the print in progress; null when no print is being counted.
let printBudget: number | null = null;

// The checker reads `factory.createX` off the same shared object at every call,
// so wrapping its methods once is enough to see every node the printer makes.
// Outside a counted print the wrapper only adds a null check. The JSDoc node
// creators are lazy getters, which the printer never reaches for, so only plain
// methods are wrapped.
for (const [name, desc] of Object.entries(Object.getOwnPropertyDescriptors(ts.factory))) {
  const fn = desc.value;
  if (typeof fn !== 'function' || !desc.writable) continue;
  (ts.factory as unknown as Record<string, unknown>)[name] = function (this: unknown, ...args: unknown[]) {
    if (printBudget !== null && --printBudget < 0) throw new PrintBudgetExceeded();
    return (fn as (...a: unknown[]) => unknown).apply(this, args);
  };
}

// getText(), or null when the print ran past the budget and was abandoned.
export function boundedTypeText(type: Type, contextNode?: Node): string | null {
  printBudget = PRINT_NODE_BUDGET;
  try {
    return type.getText(contextNode);
  } catch (err) {
    if (err instanceof PrintBudgetExceeded) return null;
    throw err;
  } finally {
    printBudget = null;
  }
}

const UNPRINTABLE = UNPRINTABLE_SUFFIX.slice(' & '.length);

// What a type that tripped the budget is recorded as. The `any` makes the variance
// probe decline to answer, so a changed text surfaces as review-only, never as a
// proven break.
//
// With an annotation the text is deterministic: the annotation, then the marker.
// Equal annotations compare equal, as they did before the budget existed (the
// tool's model is that a name spelled the same on both sides is the same type),
// and differing ones stay review. The annotation leads so a reader sees what was
// skipped.
//
// Heritage clauses get the same text. The classifier strips the marker before
// reading a base name, and never grades a heritage change proven when either
// side carries it (`UNPRINTABLE_SUFFIX` in unprintable.ts holds the text).
//
// With no annotation there is nothing to compare at all, so the marker carries a
// random nonce: the two sides can never be equal, and the symbol is always
// reported as not compared. A per-process counter would make `snapshot` output
// repeatable, but sides extracted in separate processes would number their
// markers alike and compare equal. Only such a type loses reproducibility.
export function unprintableType(annotationNode?: Node): SerializedType {
  if (!annotationNode) {
    const nonce = Math.random().toString(36).slice(2, 10);
    return { text: UNPRINTABLE.replace(' */', ` (${nonce}) */`) };
  }
  return { text: `${normalizeTypeText(printTypeNode(annotationNode))}${UNPRINTABLE_SUFFIX}` };
}

export function serializeType(type: Type, contextNode: Node, annotationNode?: Node): SerializedType {
  const printed = boundedTypeText(type, contextNode);
  // Not handed to the annotation check below, which would return the bare
  // annotation: a differing annotation must stay review-only (see unprintableType).
  if (printed === null) return unprintableType(annotationNode);
  const computed = normalizeTypeText(printed);
  if (annotationNode) {
    const intrinsic = (type.compilerType as { intrinsicName?: string }).intrinsicName;
    // Print the annotation rather than slicing its source. This is the one place a
    // snapshot can end up holding text the checker did not produce, and slicing put
    // author formatting into it: `M<string,number>` and `M< string, number >` are the
    // same unresolvable type but differ as characters, and `normalizeTypeText` only
    // collapses runs of whitespace, so the space after a comma survives and reads as
    // a changed type. `normalizeTypeText` still runs, for the `import("...")` strip.
    const source = normalizeTypeText(printTypeNode(annotationNode));
    // `error` intrinsic catches the top-level case; a higher `any` count in the
    // computed text catches a collapsed `any` that leaked in from a nested
    // unresolved symbol, even when the source already has a genuine `any` field.
    if (intrinsic === 'error' || countAnyKeywords(computed) > countAnyKeywords(source)) {
      return { text: source };
    }
  }
  return { text: computed };
}
