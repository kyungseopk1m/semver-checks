import { Project, Node } from 'ts-morph';
import type { ApiTypeParameter } from '../extract/api-snapshot.js';
import { computeLiteralSpans, isInsideLiteral } from './literal-spans.js';

// Build a rename map that lets us treat `<T>(x: T)` and `<S>(x: S)` as the same
// signature. The map projects each new type-parameter identifier onto its
// positional old counterpart so that a downstream textual comparison can
// recognise alpha-equivalent rewrites as no-ops. We bail (`null`) when the
// arities differ — that is a real generic-arity change and the existing
// classifier handles it — or when every name already matches.
export function buildTypeParamRenameMap(
  oldTPs: ApiTypeParameter[],
  newTPs: ApiTypeParameter[],
): Map<string, string> | null {
  if (oldTPs.length !== newTPs.length || oldTPs.length === 0) return null;
  const map = new Map<string, string>();
  for (let i = 0; i < oldTPs.length; i++) {
    if (oldTPs[i].name !== newTPs[i].name) map.set(newTPs[i].name, oldTPs[i].name);
  }
  return map.size === 0 ? null : map;
}

// Combine a container-level rename (e.g. `interface Box<T>` vs `interface Box<S>`)
// with a signature-local rename so a single `renameTypeText` pass aligns the new
// text onto the old names across *both* scopes. Container entries whose key is
// shadowed by a signature-local type-parameter name are dropped — TypeScript's
// lexical scope makes the inner name win, so the container rename must not
// reach into a signature body that re-declares the same identifier.
export function combineRenames(
  containerRename: Map<string, string> | null,
  sigRename: Map<string, string> | null,
  sigNames: Set<string>,
): Map<string, string> | null {
  const combined = new Map<string, string>();
  if (containerRename) {
    for (const [from, to] of containerRename) {
      if (!sigNames.has(from)) combined.set(from, to);
    }
  }
  if (sigRename) {
    for (const [from, to] of sigRename) {
      combined.set(from, to);
    }
  }
  return combined.size === 0 ? null : combined;
}

// Lexical binders introduce their own scope that a purely textual rename cannot
// reason about. `infer X` (inside a conditional) and a mapped-type key binder
// (`[K in ...]`) both declare names that can *shadow* an outer type parameter.
// Renaming `<S>` to `<T>` in `S extends Array<infer T> ? S : never` yields text
// identical to the structurally *different* `T extends Array<infer T> ? T :
// never` — where the branch `T` binds to the `infer` result, not the parameter
// — which would erase a real breaking change as a fast-path no-op. When a binder
// is present we therefore decline to rename, so the textual fast-path fails and
// the comparison falls through to the conservative variance / conditional-guard
// path (which bails to major for these unresolved generics).
function hasLexicalBinder(text: string): boolean {
  const spans = computeLiteralSpans(text);
  const inferRe = /\binfer\b/gu;
  let m: RegExpExecArray | null;
  while ((m = inferRe.exec(text)) !== null) {
    if (!isInsideLiteral(spans, m.index, m.index + 'infer'.length - 1)) return true;
  }
  // Mapped-type key declaration: `[ K in ... ]`. Indexed access (`T[K]`) has no
  // `in`, and a generic argument list (`Array<T>`) has no brackets, so neither
  // is matched.
  const mappedRe = /\[\s*[\p{ID_Start}$_][\p{ID_Continue}$]*\s+in\b/gu;
  while ((m = mappedRe.exec(text)) !== null) {
    if (!isInsideLiteral(spans, m.index, m.index)) return true;
  }
  return false;
}

// Wrapper so a bare type text parses as a complete statement; the trailing `)`
// and `;` close it. The prefix length is subtracted from node offsets to map
// back onto the original `text`.
const RENAME_PREFIX = 'type __sc_rename__ = (';

let renameProject: Project | undefined;
function getRenameProject(): Project {
  if (!renameProject) {
    renameProject = new Project({
      useInMemoryFileSystem: true,
      compilerOptions: { noEmit: true, skipLibCheck: true },
    });
  }
  return renameProject;
}

// Apply a type-parameter rename to a serialized type text so that `<T>(x: T)`
// and `<S>(x: S)` are recognised as the same signature.
//
// The rename is AST-based: we parse the type and rewrite *only* identifiers in
// type-reference position (a `TypeReferenceNode`'s `typeName`). A purely textual
// substitution cannot tell a type-parameter use apart from an object-type
// property key (`{ T: number }`), a member-access qualifier (`Lib.T`), or a
// string literal type (`'T'`) — rewriting any of those fabricates a false
// equivalence and erases a real breaking change (e.g. a renamed public property
// key). Those positions are never a `TypeReference` type-name, so the AST walk
// skips them for free, which also subsumes the old regex's literal-span,
// member-access, and Unicode-boundary guards.
//
// `hasLexicalBinder` still bails: even a structurally correct rename can make
// the new name collide with an existing `infer` / mapped binder and silently
// shadow it, so we decline and let the conservative variance / guard path run.
export function renameTypeText(text: string, mapping: Map<string, string> | null): string {
  if (!mapping || mapping.size === 0) return text;
  if (hasLexicalBinder(text)) return text;

  const project = getRenameProject();
  const sourceFile = project.createSourceFile('__sc_rename__.ts', `${RENAME_PREFIX}${text});`, {
    overwrite: true,
  });
  try {
    const edits: Array<{ start: number; end: number; to: string }> = [];
    sourceFile.forEachDescendant((node) => {
      if (!Node.isTypeReference(node)) return;
      const nameNode = node.getTypeName();
      // A `QualifiedName` (`Lib.T`) is member access, not a type-parameter use.
      if (!Node.isIdentifier(nameNode)) return;
      const to = mapping.get(nameNode.getText());
      if (to === undefined) return;
      edits.push({
        start: nameNode.getStart() - RENAME_PREFIX.length,
        end: nameNode.getEnd() - RENAME_PREFIX.length,
        to,
      });
    });
    if (edits.length === 0) return text;
    // Apply right-to-left so earlier offsets stay valid as we splice.
    edits.sort((a, b) => b.start - a.start);
    let result = text;
    for (const edit of edits) {
      result = result.slice(0, edit.start) + edit.to + result.slice(edit.end);
    }
    return result;
  } finally {
    project.removeSourceFile(sourceFile);
  }
}
