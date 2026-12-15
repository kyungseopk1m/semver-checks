import { Project, Type, Node, SyntaxKind, DiagnosticCategory, ts } from 'ts-morph';
import type { SourceFile, ModuleDeclaration, ClassDeclaration } from 'ts-morph';
import path from 'path';
import fs from 'fs';
import { UNPRINTABLE_SUFFIX } from './unprintable.js';
import type {
  ApiSnapshot,
  ApiSymbol,
  ApiFunctionSymbol,
  ApiFunctionSignature,
  ApiParameter,
  ApiTypeParameter,
  ApiInterfaceSymbol,
  ApiInterfaceProperty,
  ApiInterfaceMethod,
  ApiIndexSignature,
  ApiTypeAliasSymbol,
  ApiEnumSymbol,
  ApiEnumMember,
  ApiClassSymbol,
  ApiVariableSymbol,
  ApiObjectMembers,
  SerializedType,
} from './api-snapshot.js';

// TypeScript grades a deprecated *compiler option* as an Error: 5101 "Option X is
// deprecated" and 5107 "Option 'moduleResolution=node10' is deprecated". Since TS 6.0
// those fire on the perfectly ordinary `"moduleResolution": "node"` (and `target: es5`,
// `module: umd`, ...) that thousands of published tsconfigs still carry. Neither says
// anything about whether the declarations parsed, so surfacing them as "the API
// snapshot may be incomplete" is a false alarm.
//
// Deliberately NOT listed: 5102 / 5108, the "has been removed" successors. 5107's own
// text says the option "will stop functioning in TypeScript 7.0" — at which point the
// option really is gone and resolution really can be broken, so that diagnostic should
// reach the warning rather than having been pre-silenced here. Add them only against a
// reproduction showing the snapshot is fine.
//
// Filtering by code rather than by "has no source file" is deliberate: 5023 (unknown
// option) and 5109/5110 (module / moduleResolution mismatch) are equally file-less
// and DO signal broken resolution, so they must keep reaching the warning.
const DEPRECATED_OPTION_CODES = new Set([5101, 5107]);

// Reused across the whole extraction: creating a printer per node is pure overhead.
const TYPE_NODE_PRINTER = ts.createPrinter({ removeComments: true });

function printTypeNode(node: Node): string {
  return TYPE_NODE_PRINTER.printNode(ts.EmitHint.Unspecified, node.compilerNode, node.getSourceFile().compilerNode);
}

export function extractFromPath(projectPath: string, entry?: string | string[]): ApiSnapshot {
  const project = new Project({
    tsConfigFilePath: path.join(projectPath, 'tsconfig.json'),
    skipAddingFilesFromTsConfig: false,
    // Nothing is emitted, so output-layout errors (TS5011: outDir without rootDir) are not about the declarations.
    compilerOptions: { noEmit: true },
  });

  // P1: Warn on TypeScript errors so users aren't silently misled by ts-morph's
  // error-recovery mode. Limit to 5 messages to avoid flooding stderr.
  const diagnostics = project.getPreEmitDiagnostics()
    .filter((d) => d.getCategory() === DiagnosticCategory.Error)
    .filter((d) => !DEPRECATED_OPTION_CODES.has(d.getCode()));
  if (diagnostics.length > 0) {
    const msgs = diagnostics.slice(0, 5).map((d) => {
      const file = d.getSourceFile()?.getFilePath() ?? 'unknown';
      const line = d.getLineNumber() ?? '?';
      const msgText = d.getMessageText();
      const msg = typeof msgText === 'string' ? msgText : msgText.getMessageText();
      return `  ${file}:${line} - ${msg}`;
    }).join('\n');
    process.stderr.write(
      `[semver-checks] ${diagnostics.length} TypeScript error(s) in the analyzed project:\n${msgs}\n` +
      `  The API snapshot may be incomplete, so the recommended bump can under-report breaking changes.\n` +
      `  Fix the type errors (or point --entry at a clean entry) for a reliable result.\n`,
    );
  }

  const entryFiles = resolveEntries(project, projectPath, entry);
  const entrypoints: Record<string, Record<string, ApiSymbol>> = {};
  for (const [subpath, file] of Object.entries(entryFiles)) {
    const own = collectContainerExports(file);
    entrypoints[subpath] = Object.keys(own).length > 0 ? own : collectAmbientModuleExports(project, file, projectPath);
  }

  return { entrypoints };
}

// The quoted name of an ambient `declare module 'x' { ... }`, or null for a
// plain `namespace` / `declare global` block. ts-morph hands back the name with
// its quotes attached, and only a string-literal name makes it a module.
function ambientModuleName(mod: ModuleDeclaration): string | null {
  const name = mod.getName();
  const quoted = /^['"](.*)['"]$/.exec(name);
  return quoted ? quoted[1] : null;
}

function readPackageName(projectPath: string): string | null {
  try {
    const name = JSON.parse(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf-8')).name;
    return typeof name === 'string' ? name : null;
  } catch {
    return null;
  }
}

// Fallback surface for a package that declares its API in an ambient
// `declare module 'pkg' { ... }` block rather than exporting from the entry file.
//
// This is the legacy CJS / DefinitelyTyped convention, and mongoose is the live
// example: nothing is exported *from* `types/index.d.ts`, so
// `getExportedDeclarations()` on it is empty and the whole package reads as
// having no public API. TypeScript merges every `declare module 'mongoose'`
// block in the program into one module — mongoose spreads its across 26 files --
// so the blocks have to be gathered project-wide, not just from the entry.
//
// Only reached when the entry exports nothing of its own, so a package with a
// normal surface plus an augmentation of some other module is unaffected.
function collectAmbientModuleExports(
  project: Project,
  entryFile: SourceFile,
  projectPath: string,
): Record<string, ApiSymbol> {
  const declaredInEntry = entryFile.getModules().map(ambientModuleName).filter((n): n is string => n !== null);
  if (declaredInEntry.length === 0) return {};

  // An entry that augments several modules (mongoose's own, plus `bson`) is
  // describing its own surface with the block that carries the package name.
  const pkgName = readPackageName(projectPath);
  const wanted = new Set(pkgName !== null && declaredInEntry.includes(pkgName) ? [pkgName] : declaredInEntry);

  const result: Record<string, ApiSymbol> = {};
  for (const sourceFile of project.getSourceFiles()) {
    for (const mod of sourceFile.getModules()) {
      const name = ambientModuleName(mod);
      if (name === null || !wanted.has(name)) continue;
      Object.assign(result, collectContainerExports(mod));
    }
  }
  return result;
}

const DTS_SUFFIXES = ['.d.ts', '.d.mts', '.d.cts'] as const;
const isDtsPath = (p: string): boolean => DTS_SUFFIXES.some((s) => p.endsWith(s));

// TypeScript's extension substitution: an `exports` target that names only its
// runtime file still resolves to the declaration with the analogous extension.
// Without it a subpath shipping no `types` condition reads as having no public
// surface at all, which is how kysely's six subpaths and every one of ethers'
// went unanalyzed.
const JS_TO_DTS: ReadonlyArray<readonly [string, string]> = [
  ['.mjs', '.d.mts'],
  ['.cjs', '.d.cts'],
  ['.js', '.d.ts'],
];
function dtsForJs(p: string): string | null {
  for (const [js, dts] of JS_TO_DTS) if (p.endsWith(js)) return `${p.slice(0, -js.length)}${dts}`;
  return null;
}

// A `types@{selector}` condition matches only when the TypeScript doing the
// analysis satisfies the selector, the same rule `typesVersions` uses. Taking it
// unconditionally is how kysely's `types@<5.4` won: it points at a three-symbol
// stub that exists to tell old compilers to upgrade, and it never changes between
// releases, so every kysely release compared as having no API at all.
//
// The selector grammar is the compiler's, so the compiler answers. A comparator
// written here reads `^6.0`, `~6.0` and `*` as non-matching and a two-clause
// `>=3.1 <4.0` as matching, all four wrong, and the first three turn a package
// that resolves today into a hard error.
//
// ts-morph re-exports the compiler namespace but not this helper's type, so the
// shape is named here. If a future bundled compiler stops exposing it, every
// versioned condition is skipped: that surfaces as a loud "could not find an entry
// file" rather than as a confidently wrong declaration file.
const versionedTypesKeys = ts as unknown as {
  isApplicableVersionedTypesKey?: (conditions: readonly string[], key: string) => boolean;
};

function typesConditionApplies(key: string): boolean {
  return versionedTypesKeys.isApplicableVersionedTypesKey?.(['types'], key) ?? false;
}

// Map a declared types path back to its working-tree source: dist→src and
// .d.ts/.d.mts/.d.cts → .ts/.mts/.cts. Published tarballs ship only declarations,
// so the raw path is also tried separately (see resolveRawDecl).
function declToSrc(typesPath: string): string {
  return typesPath
    .replace('/dist/mjs/', '/src/')
    .replace(/\.d\.ts$/, '.ts')
    .replace(/\.d\.mts$/, '.mts')
    .replace(/\.d\.cts$/, '.cts');
}

// First candidate that resolves to a working-tree source file (dist mapped to src).
// Preferred over the declared .d.ts so a stale/unbuilt dist never masks source
// changes (see the resolveEntries fallback ordering).
function resolveMappedSource(
  project: Project,
  projectPath: string,
  candidates: string[],
): SourceFile | undefined {
  for (const tp of candidates) {
    const f = project.getSourceFile(path.join(projectPath, declToSrc(tp)));
    if (f) return f;
  }
  return undefined;
}

// First candidate that resolves to its declared file as-is (the published tarball
// case: .d.ts/.d.mts/.d.cts shipped without source).
function resolveRawDecl(
  project: Project,
  projectPath: string,
  candidates: string[],
): SourceFile | undefined {
  for (const tp of candidates) {
    const f = project.getSourceFile(path.join(projectPath, tp));
    if (f) return f;
  }
  return undefined;
}

// All candidate declaration paths from a package.json "exports" subpath value, in
// preference order. A value is a bare string or a nested conditions object; types
// can live under a `types` key or any condition (`require`/`import`/`node`/
// `browser`/`module`/`default`), arbitrarily nested. `.d.ts` candidates are
// ordered before `.d.mts`/`.d.cts` because the default tsconfig include always
// loads `.d.ts`, whereas mts/cts loading depends on the include globs.
// `allowSubstitution` is off for a working tree. Substitution exists to read a
// published tarball, and letting it win there would hand back a stale `dist/`
// declaration instead of the source the root fallback deliberately prefers.
function typesCandidatesFromExportsValue(
  value: unknown,
  allowSubstitution: boolean,
): { declared: string[]; substituted: string[] } {
  // `import` before `require` preserves v0.6.0's watched-surface preference (it
  // read `import.types` first): when a package ships separate ESM and CJS
  // declaration files of the *same* extension, the ESM surface stays the one
  // analyzed rather than silently flipping to CJS.
  const PRIORITY_CONDS = ['import', 'require', 'node', 'node-addons', 'browser', 'module', 'default'];
  const out: string[] = [];
  const leading: string[] = [];
  // Substituted candidates stay in their own list so they can rank below every
  // declared types path all the way through resolution. Merging them would flip a
  // root that declares a `.d.cts` onto a `.d.ts` substituted from its `import`
  // target, since the declaration-first sort runs across whatever list it is given.
  const substituted: string[] = [];
  const visit = (v: unknown): void => {
    if (typeof v === 'string') {
      if (isDtsPath(v)) out.push(v);
      else if (allowSubstitution) {
        const d = dtsForJs(v);
        if (d) substituted.push(d);
      }
      return;
    }
    // An `exports` value can be a fallback array (e.g. `[{ types, default }, "./x.js"]`).
    // Walk each alternative; the .d.ts-first ordering below picks the best candidate.
    if (Array.isArray(v)) {
      for (const item of v) visit(item);
      return;
    }
    if (v && typeof v === 'object') {
      const obj = v as Record<string, unknown>;
      // `types` and every satisfied `types@{selector}` compete in written order,
      // because that is how the compiler picks: the first matching condition wins.
      // jotai 3 lists `types@>=5.5` before a `types` that points at an empty
      // "upgrade TypeScript" stub, and taking `types` first read the stub.
      let plainTypesAhead = 'types' in obj;
      for (const [k, cv] of Object.entries(obj)) {
        if (k === 'types') {
          plainTypesAhead = false;
          if (typeof cv === 'string' && isDtsPath(cv)) out.push(cv);
        } else if (k.startsWith('types@') && typesConditionApplies(k)) {
          // Written before a plain `types` with nothing collected ahead of it,
          // this is the condition the compiler takes and the plain one is its
          // fallback. Hold it out of the `.d.ts`-first sort below, which would
          // otherwise rank a stub `types: x.d.ts` above `types@>=5.5: y.d.mts`.
          const leads = plainTypesAhead && out.length === 0;
          visit(cv);
          if (leads) leading.push(...out.splice(0));
        }
      }
      for (const cond of PRIORITY_CONDS) if (obj[cond] !== undefined) visit(obj[cond]);
      for (const [k, cv] of Object.entries(obj)) {
        if (k === 'types' || k.startsWith('types@') || PRIORITY_CONDS.includes(k)) continue;
        visit(cv);
      }
    }
  };
  visit(value);
  const seen = new Set<string>();
  const deduped = (paths: string[]): string[] => paths.filter((p) => (seen.has(p) ? false : (seen.add(p), true)));
  const dedupedDtsFirst = (paths: string[]): string[] =>
    deduped([...paths.filter((p) => p.endsWith('.d.ts')), ...paths.filter((p) => !p.endsWith('.d.ts'))]);
  return { declared: [...deduped(leading), ...dedupedDtsFirst(out)], substituted: dedupedDtsFirst(substituted) };
}

// Resolve one or more entry source files keyed by export subpath ('.' for root).
// Honors an explicit `entry` (single file or list), then a package.json "exports"
// map (multiple subpaths), then falls back to conventional single-entry layouts.
function resolveEntries(
  project: Project,
  projectPath: string,
  entry?: string | string[],
): Record<string, SourceFile> {
  // Explicit entry/entries take precedence. A single string maps to the root '.';
  // a list is keyed by each relative file path so distinct entries stay separate.
  if (entry !== undefined) {
    const entries = Array.isArray(entry) ? entry : [entry];
    const result: Record<string, SourceFile> = {};
    for (const e of entries) {
      const file = project.getSourceFile(path.join(projectPath, e));
      if (!file) throw new Error(`Entry file not found: ${e}`);
      result[entries.length === 1 ? '.' : e] = file;
    }
    return result;
  }

  // Auto-detect from package.json
  let rootCandidates: string[] = [];
  // A working tree is analyzed from its source, so extension substitution is only
  // offered to a published tarball. Same test the root fallback below uses, so the
  // two cannot disagree about which kind of tree this is.
  const hasWorkingTreeSource = Boolean(
    project.getSourceFile(path.join(projectPath, 'src', 'index.ts')) ??
      project.getSourceFile(path.join(projectPath, 'index.ts')),
  );
  // True when `exports` is a subpath map that deliberately omits a `.` root entry.
  // Such a package has no public root surface, so the conventional-root fallback
  // below must NOT fabricate one from a stray root index.d.ts.
  let exportsSubpathsWithoutRoot = false;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf-8'));
    const exportsField = pkg.exports;

    // Multi-entry "exports" map: walk every subpath ('.', './utils', ...) and
    // resolve each to its declared types source. Subpaths without a resolvable
    // declaration entry are skipped (e.g. `default`-only without `types`). A
    // verbose warning helps surface partial-coverage exports maps that would
    // otherwise cause spurious `entrypoint-added` reports the next time a `types`
    // field is added to that subpath.
    if (exportsField && typeof exportsField === 'object' && !Array.isArray(exportsField)) {
      const result: Record<string, SourceFile> = {};
      const skipped: string[] = [];
      for (const [subpath, value] of Object.entries(exportsField)) {
        if (!subpath.startsWith('.')) continue;
        const { declared, substituted } = typesCandidatesFromExportsValue(value, !hasWorkingTreeSource);
        if (declared.length === 0 && substituted.length === 0) {
          skipped.push(subpath);
          continue;
        }
        // Declared paths are exhausted before a substituted one is considered, so a
        // subpath that says where its types are is resolved exactly as it was.
        const file =
          resolveMappedSource(project, projectPath, declared) ??
          resolveRawDecl(project, projectPath, declared) ??
          resolveMappedSource(project, projectPath, substituted) ??
          resolveRawDecl(project, projectPath, substituted);
        if (file) result[subpath] = file;
        else skipped.push(subpath);
      }
      if (Object.keys(result).length > 0) {
        if (skipped.length > 0 && process.env['SEMVER_CHECKS_VERBOSE']) {
          process.stderr.write(
            `[semver-checks] exports map subpaths skipped (no resolvable types entry): ${skipped.join(', ')}\n`,
          );
        }
        return result;
      }
    }

    // Single root entry. Gather every candidate declaration path — from the '.'
    // exports conditions (any nesting), then the top-level `types`/`typings`
    // fields — and try them all. Crucially the top-level fields are appended as
    // fallbacks rather than short-circuited: a package whose `.` export points its
    // `import.types` at a `.d.mts` still resolves via its `.d.ts` `types` field.
    //
    // The root export value is `exports['.']` for a subpath map, but a bare string
    // (`"exports": "./index.js"`) or a flat conditions object
    // (`"exports": { "types": "./index.d.ts", "default": "./index.js" }`) IS itself
    // the '.' value — the common modern-ESM shape (p-limit, execa, ...). Reading
    // only `exports['.']` there is `undefined`, so the `types` condition sitting in
    // that object was never looked at.
    const hasSubpathKeys =
      exportsField !== null && typeof exportsField === 'object' && !Array.isArray(exportsField) &&
      Object.keys(exportsField).some((k) => k.startsWith('.'));
    exportsSubpathsWithoutRoot =
      hasSubpathKeys && !Object.prototype.hasOwnProperty.call(exportsField, '.');
    const main = hasSubpathKeys ? (exportsField as Record<string, unknown>)['.'] : exportsField;
    const rootExports =
      main !== undefined
        ? typesCandidatesFromExportsValue(main, !hasWorkingTreeSource)
        : { declared: [], substituted: [] };
    const gathered = [
      ...rootExports.declared,
      ...(typeof pkg.types === 'string' && isDtsPath(pkg.types) ? [pkg.types] : []),
      ...(typeof pkg.typings === 'string' && isDtsPath(pkg.typings) ? [pkg.typings] : []),
    ].filter((p, i, a) => a.indexOf(p) === i);
    // Prefer `.d.ts` over `.d.mts`/`.d.cts` across the whole candidate set: a
    // package that ships both should be analysed from one consistent declaration
    // file, and `.d.ts` is the one the default tsconfig include always loads.
    // The sort runs inside each list rather than across both, so a substituted
    // `.d.ts` never overtakes a declared `.d.mts` or `.d.cts`.
    const dtsFirst = (paths: string[]): string[] => [
      ...paths.filter((p) => p.endsWith('.d.ts')),
      ...paths.filter((p) => !p.endsWith('.d.ts')),
    ];
    rootCandidates = [...dtsFirst(gathered), ...dtsFirst(rootExports.substituted)];

    // Source layout (working tree): map the declared path back to its source.
    const fromSource = resolveMappedSource(project, projectPath, rootCandidates);
    if (fromSource) return { '.': fromSource };
  } catch {}

  // Fallback to real source before the declared .d.ts: a working tree with a
  // stale or unbuilt dist/ would otherwise be analyzed from its outdated
  // declarations, silently masking source-only API changes. Skipped when `exports`
  // is a subpath map without a `.` root — that package has no public root entry, so
  // an internal `src/index.ts` must not be fabricated into one (it would invent a
  // non-exported surface, and across versions a spurious entrypoint-added/removed).
  const fallback = exportsSubpathsWithoutRoot
    ? undefined
    : project.getSourceFile(path.join(projectPath, 'src', 'index.ts')) ??
      project.getSourceFile(path.join(projectPath, 'index.ts'));
  if (fallback) return { '.': fallback };

  // Last resort: the declared types entry itself. Published npm tarballs ship
  // their declarations but no .ts source, so this is their entry point.
  const fromDecl = resolveRawDecl(project, projectPath, rootCandidates);
  if (fromDecl) return { '.': fromDecl };

  // Conventional root declaration. Packages with no `exports`/`types` fields (older
  // single-file libs like chalk 4.x's `{ "main": "source" }`, or a bare-string
  // `"exports": "./index.js"`) still ship an `index.d.ts` at the root. The
  // synthesized tsconfig already loaded it, so a direct lookup resolves it.
  // Skipped when `exports` is a subpath map without a `.` root: that package has no
  // public root entry, so a root index.d.ts is an internal file, not the surface.
  const fromConventionalDecl = exportsSubpathsWithoutRoot
    ? undefined
    : project.getSourceFile(path.join(projectPath, 'index.d.ts')) ??
      project.getSourceFile(path.join(projectPath, 'index.d.mts')) ??
      project.getSourceFile(path.join(projectPath, 'index.d.cts'));
  if (fromConventionalDecl) return { '.': fromConventionalDecl };

  // Subpath-only `exports` deliberately skipped the root source/declaration
  // fallbacks above, so listing them as "looked for" would misreport what happened.
  // Explain the actual cause (no `.` root) and the two real ways forward instead.
  if (exportsSubpathsWithoutRoot) {
    throw new Error(
      `Could not find an entry file under ${projectPath}.\n` +
        `  package.json "exports" maps subpaths but declares no "." root, so there is no public root entry to analyze.\n` +
        `  Point --entry at the intended source (e.g. --entry src/index.ts), or check that the subpath build output exists.`,
    );
  }

  const looked = [
    'package.json "exports"/"types"',
    'src/index.ts',
    'index.ts',
    'index.d.ts',
    ...(rootCandidates.length ? [`declared types (${rootCandidates.join(', ')})`] : []),
  ];
  throw new Error(
    `Could not find an entry file under ${projectPath}.\n` +
      `  Looked for: ${looked.join(', ')}.\n` +
      `  Pass one explicitly, e.g. --entry src/index.ts`,
  );
}

// Collect exported declarations from a source file OR a namespace/module body.
// Both expose getExportedDeclarations(), so namespace bodies are handled by the
// same logic recursively (see the namespace-side branch below).
// `enclosing` holds the declarations on the current recursion path. A namespace can
// list itself among its exports (`namespace foo { export { foo as default, foo } }`
// merged with `function foo`), and walking into it again would never end. Only the
// path is tracked, not every namespace seen, so the same namespace reached under
// two different names still gets its members listed under both.
function collectContainerExports(
  container: SourceFile | ModuleDeclaration,
  enclosing: Set<Node> = new Set(),
): Record<string, ApiSymbol> {
  const result: Record<string, ApiSymbol> = {};

  const exportedDeclarations = container.getExportedDeclarations();

  for (const [name, declarations] of exportedDeclarations) {
    if (declarations.length === 0) continue;

    // A single name can resolve to multiple declarations (declaration merging) —
    // e.g. a function or class merged with a same-named namespace. Process the
    // value side and the namespace side separately so neither is dropped.
    const moduleDecls = declarations.filter((d) => Node.isModuleDeclaration(d));
    const valueDecls = declarations.filter((d) => !Node.isModuleDeclaration(d));

    // Value side: overloaded functions produce multiple FunctionDeclaration nodes.
    const fnDecls = valueDecls.filter((d) => Node.isFunctionDeclaration(d));
    if (fnDecls.length > 1) {
      const overloads = fnDecls.filter((d) => (d as any).isOverload?.());
      const sigDecls = overloads.length > 0 ? overloads : fnDecls.slice(0, 1);
      const signatures = sigDecls.flatMap((d) => convertFunctionSignatures(d));
      result[name] = { kind: 'function', name, signatures };
    } else if (valueDecls.length > 0) {
      try {
        const symbol = convertDeclaration(name, valueDecls[0]);
        if (symbol) result[name] = symbol;
      } catch (err) {
        if (process.env['SEMVER_CHECKS_VERBOSE']) {
          process.stderr.write(`[semver-checks] warning: could not analyze '${name}': ${err}\n`);
        }
        // The checker itself can throw on a declaration (type-fest 5.7.0's
        // `IntRange` builds a tuple too large to represent). Dropping the name
        // would read as a proven removal, so keep it as an alias whose text is the
        // declaration's own source plus the not-compared marker: an unchanged
        // declaration compares equal, a changed one stays review-only, and a
        // successful analysis on the other side is a review-only kind or text change.
        const typeNode = Node.isTypeAliasDeclaration(valueDecls[0]) ? valueDecls[0].getTypeNode() : undefined;
        result[name] = {
          kind: 'type-alias',
          name,
          type: unprintableType(typeNode ?? valueDecls[0]),
          typeParameters: convertTypeParams(valueDecls[0]),
        };
      }
    }

    const extracted = result[name];
    if (
      (extracted?.kind === 'interface' || extracted?.kind === 'type-alias') &&
      declarations.every(
        (d) =>
          Node.isInterfaceDeclaration(d) ||
          Node.isTypeAliasDeclaration(d) ||
          (Node.isModuleDeclaration(d) && !d.getSymbol()?.hasFlags(ts.SymbolFlags.ValueModule)),
      )
    ) {
      extracted.typeOnly = true;
    }

    if (
      (extracted?.kind === 'class' || extracted?.kind === 'function' || extracted?.kind === 'variable' || extracted?.kind === 'enum') &&
      exportedAsValue(container, name)
    ) {
      extracted.valueExport = true;
    }

    // Namespace side: recurse into each namespace body.
    if (moduleDecls.length > 0) {
      const nsSymbols: Record<string, ApiSymbol> = {};
      // Every block of a namespace merged across several `declare namespace`
      // blocks is the same container, so all of them go on the path at once.
      const onPath = container.getSymbol()?.getDeclarations() ?? [container];
      for (const d of onPath) enclosing.add(d);
      for (const md of moduleDecls) {
        if (enclosing.has(md)) continue;
        Object.assign(nsSymbols, collectContainerExports(md, enclosing));
      }
      for (const d of onPath) enclosing.delete(d);
      if (name in result) {
        // Merged with a value (function/class/...): flatten namespace members as
        // `name.child` so they aren't shadowed by the value symbol.
        for (const [childName, childSym] of Object.entries(nsSymbols)) {
          result[`${name}.${childName}`] = childSym;
        }
      } else {
        result[name] = { kind: 'namespace', name, symbols: nsSymbols };
      }
    }
  }

  return result;
}

// Walks the export path of `name` link by link and answers false at the first
// type-only one (`export type { C }`, `import type { C }` re-exported). A name the
// container's own export table does not hold came in through `export *`, so the
// walk continues in the modules it re-exports. `export type *` leaves no link to
// see, so a program holding one is not traced at all.
function exportedAsValue(container: SourceFile | ModuleDeclaration, name: string, depth = 0): boolean {
  if (depth > 16 || hasTypeOnlyStarExport(container.getProject())) return false;
  let symbol = container.getSymbol()?.getExport(name);
  if (!symbol && Node.isSourceFile(container)) {
    return container
      .getExportDeclarations()
      .filter((d) => !d.hasNamedExports() && !d.getNamespaceExport())
      .some((d) => {
        const target = d.getModuleSpecifierSourceFile();
        return target !== undefined && exportedAsValue(target, name, depth + 1);
      });
  }
  for (let hops = 0; symbol && hops < 64; hops++) {
    if (symbol.getDeclarations().some((d) => ts.isTypeOnlyImportOrExportDeclaration(d.compilerNode))) return false;
    if (!symbol.isAlias()) return true;
    symbol = symbol.getImmediatelyAliasedSymbol();
  }
  return false;
}

const typeOnlyStarExports = new WeakMap<Project, boolean>();
function hasTypeOnlyStarExport(project: Project): boolean {
  let found = typeOnlyStarExports.get(project);
  if (found === undefined) {
    found = project
      .getSourceFiles()
      .some((sf) => sf.getExportDeclarations().some((d) => d.isTypeOnly() && !d.hasNamedExports()));
    typeOnlyStarExports.set(project, found);
  }
  return found;
}

function convertDeclaration(name: string, node: Node): ApiSymbol | null {
  if (Node.isFunctionDeclaration(node) || Node.isFunctionExpression(node) || Node.isArrowFunction(node)) {
    return convertFunction(name, node);
  }

  if (Node.isInterfaceDeclaration(node)) {
    return convertInterface(name, node);
  }

  if (Node.isTypeAliasDeclaration(node)) {
    return convertTypeAlias(name, node);
  }

  if (Node.isEnumDeclaration(node)) {
    return convertEnum(name, node);
  }

  if (Node.isClassDeclaration(node)) {
    return convertClass(name, node);
  }

  if (Node.isVariableDeclaration(node)) {
    const type = node.getType();
    // If variable holds a function type, treat as function
    if (type.getCallSignatures().length > 0) {
      return convertFunctionType(name, type, node);
    }
    return convertVariable(name, node);
  }

  return null;
}

// Strip import("..."). prefixes emitted by ts-morph when a type originates from
// another file. Two snapshots extracted from different directories produce
// different absolute paths inside import("..."), causing false positive diffs.
function normalizeTypeText(text: string): string {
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
function boundedTypeText(type: Type, contextNode?: Node): string | null {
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
function unprintableType(annotationNode?: Node): SerializedType {
  if (!annotationNode) {
    const nonce = Math.random().toString(36).slice(2, 10);
    return { text: UNPRINTABLE.replace(' */', ` (${nonce}) */`) };
  }
  return { text: `${normalizeTypeText(printTypeNode(annotationNode))}${UNPRINTABLE_SUFFIX}` };
}

function serializeType(type: Type, contextNode: Node, annotationNode?: Node): SerializedType {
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

function convertTypeParams(node: Node): ApiTypeParameter[] {
  const params = (node as any).getTypeParameters?.() ?? [];
  return params.map((tp: any) => {
    // tp.getConstraint()/getDefault() return TypeNodes (AST nodes); getText() is
    // literal source text. normalizeTypeText() applied for consistency in case
    // the constraint/default references an imported type.
    const c = tp.getConstraint();
    const d = tp.getDefault();
    return {
      name: tp.getName(),
      constraint: c ? { text: normalizeTypeText(c.getText()) } : undefined,
      hasDefault: d != null,
      default: d ? { text: normalizeTypeText(d.getText()) } : undefined,
    };
  });
}

// Build an ApiFunctionSignature from a call/construct signature declaration.
// These nodes expose the same parameter / return / type-parameter accessors as
// function declarations but are not covered by convertFunctionSignatures' node
// guards (and must not force the constructor's `void` return).
// Whether a call may leave this argument out, which is what TypeScript decides:
// a `?` or a rest always can, and a default can only when no required parameter
// follows it. `(x = 1, y: string)` still needs something in `x`'s place, and its
// declaration file says `x: number | undefined`, not `x?: number`.
// Duck-typed because these nodes reach here from three different paths.
type ParamLike = {
  hasQuestionToken?: () => boolean;
  isRestParameter?: () => boolean;
  hasInitializer?: () => boolean;
  getParentOrThrow?: () => Node;
};
function paramIsOptional(param: ParamLike | undefined): boolean | undefined {
  if (!param?.hasQuestionToken || !param.isRestParameter || !param.hasInitializer) return undefined;
  if (param.hasQuestionToken() || param.isRestParameter()) return true;
  if (!param.hasInitializer()) return false;
  const siblings = ((param.getParentOrThrow?.() as { getParameters?: () => ParamLike[] } | undefined)?.getParameters?.() ?? []);
  const later = siblings.slice(siblings.indexOf(param) + 1);
  return later.every((p) => !!(p.hasQuestionToken?.() || p.isRestParameter?.() || p.hasInitializer?.()));
}

function convertSignatureFromNode(node: Node): ApiFunctionSignature {
  const n = node as any;
  const params: ApiParameter[] = (n.getParameters?.() ?? []).map((p: any) => ({
    name: p.getName(),
    type: serializeType(p.getType(), node, p.getTypeNode?.()),
    isOptional: paramIsOptional(p) ?? p.isOptional?.() ?? false,
    isRest: p.isRestParameter?.() ?? false,
  }));
  const returnNode = n.getReturnTypeNode?.();
  const returnType: SerializedType = n.getReturnType
    ? serializeType(n.getReturnType(), node, returnNode)
    : { text: 'unknown' };
  return { parameters: params, returnType, typeParameters: convertTypeParams(node) };
}

function convertFunction(name: string, node: Node): ApiFunctionSymbol {
  const signatures = convertFunctionSignatures(node);
  return { kind: 'function', name, signatures };
}

// EDGE-2: isRest fixed — check actual ParameterDeclaration instead of hardcoding false
// EDGE-3: typeParameters fixed — extract from Signature instead of hardcoding []
// EDGE-4: getText(contextNode) for path-independent type serialization
function convertFunctionType(name: string, type: Type, contextNode: Node): ApiFunctionSymbol {
  const signatures = type.getCallSignatures().map((sig) => ({
    parameters: sig.getParameters().map((p) => {
      const valueDecl = p.getValueDeclaration();
      const paramType = valueDecl ? p.getTypeAtLocation(valueDecl) : p.getDeclaredType();
      // ParameterDeclaration has isRestParameter(); use duck-typing since ts-morph
      // does not export a stable Node.isParameterDeclaration guard in all versions
      const isRest = !!(valueDecl as any)?.isRestParameter?.();
      return {
        name: p.getName(),
        type: serializeType(paramType, contextNode, (valueDecl as { getTypeNode?: () => Node | undefined } | undefined)?.getTypeNode?.()),
        // The symbol's Optional flag is set for a `?` property, never for a
        // parameter, so `(a?: string) => void` read as required. The declaration
        // says what a call may leave out.
        isOptional: paramIsOptional(valueDecl as ParamLike | undefined) ?? p.isOptional(),
        isRest,
      };
    }),
    returnType: serializeType(
      sig.getReturnType(),
      contextNode,
      (sig.getDeclaration() as { getReturnTypeNode?: () => Node | undefined } | undefined)?.getReturnTypeNode?.(),
    ),
    // EDGE-3: extract type parameters from the call signature.
    // The constraint comes from a `Type` here (not an AST node), so an
    // unresolved symbol collapses it to `any`. Route it through `serializeType`
    // with the declaration's constraint node so the source text is preserved
    // (`<T extends M | string>` must not read as `<T extends any>`).
    typeParameters: sig.getTypeParameters().map((tp) => {
      const constraintType = tp.getConstraint();
      const decl = tp.getSymbol()?.getDeclarations()?.[0];
      const constraintNode = (decl as { getConstraint?: () => Node | undefined } | undefined)?.getConstraint?.();
      const defaultType = tp.getDefault();
      const defaultNode = (decl as { getDefault?: () => Node | undefined } | undefined)?.getDefault?.();
      return {
        name: tp.getSymbol()?.getName() ?? '?',
        constraint: constraintType ? serializeType(constraintType, contextNode, constraintNode) : undefined,
        hasDefault: defaultType != null,
        default: defaultType ? serializeType(defaultType, contextNode, defaultNode) : undefined,
      };
    }),
  }));
  return { kind: 'function', name, signatures };
}

function convertFunctionSignatures(node: Node): ApiFunctionSignature[] {
  if (
    !Node.isFunctionDeclaration(node) &&
    !Node.isMethodDeclaration(node) &&
    !Node.isMethodSignature(node) &&
    !Node.isConstructorDeclaration(node)
  ) {
    return [];
  }

  // EDGE-4: use node as context for getText() to avoid absolute path leakage
  const params: ApiParameter[] = node.getParameters().map((p) => ({
    name: p.getName(),
    type: serializeType(p.getType(), node, p.getTypeNode()),
    isOptional: paramIsOptional(p) ?? p.isOptional(),
    isRest: p.isRestParameter(),
  }));

  const rawReturnType = (node as any).getReturnType?.();
  const returnTypeNode = (node as { getReturnTypeNode?: () => Node | undefined }).getReturnTypeNode?.();
  const returnType: SerializedType = Node.isConstructorDeclaration(node)
    ? { text: 'void' }
    : rawReturnType ? serializeType(rawReturnType, node, returnTypeNode) : { text: 'unknown' };

  return [{
    parameters: params,
    returnType,
    typeParameters: convertTypeParams(node),
  }];
}

// `'x'`, `"x"` and `x` declare the same member, as do `1` and `'1'`, so a quoted
// name is keyed by its value: otherwise a quote-style change reads as a removal
// plus an addition. A name that is not an identifier keeps double quotes so the
// rendered declarations still parse.
function memberName(member: { getName(): string; getNameNode?(): Node }): string {
  const nameNode = member.getNameNode?.();
  if (!nameNode || !(Node.isStringLiteral(nameNode) || Node.isNumericLiteral(nameNode))) return member.getName();
  const value = String(nameNode.getLiteralValue());
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(value) || /^[0-9]+$/.test(value) ? value : JSON.stringify(value);
}

// Extract the object-type member set shared by interfaces and object-literal
// type aliases. `node` is any TypeElementMemberedNode (InterfaceDeclaration or
// TypeLiteralNode); both expose the same getProperties()/getMethods()/
// getCall|Construct|IndexSignatures() accessors. Get/set accessors only exist on
// interfaces (type literals cannot declare them), so those calls are guarded.
function extractObjectMembers(node: Node): ApiObjectMembers {
  const memberNode = node as any;
  // EDGE-4: use node as context for getText()
  const properties: ApiInterfaceProperty[] = memberNode.getProperties().map((p: any) => ({
    name: memberName(p),
    type: serializeType(p.getType(), node, p.getTypeNode()),
    isOptional: p.hasQuestionToken(),
    isReadonly: p.isReadonly(),
  }));

  // Interfaces may declare get/set accessors too (since TS 4.3). Model them as
  // properties, mirroring the class extraction: get-only is readonly, get+set is
  // mutable, and a distinct write (setter) type is preserved so a set-only
  // narrowing surfaces even when the getter is unchanged. Object-literal type
  // aliases cannot have accessors, so these accessors are simply empty there.
  const ifaceAccessors = new Map<string, ApiInterfaceProperty>();
  for (const g of memberNode.getGetAccessors?.() ?? []) {
    ifaceAccessors.set(memberName(g), {
      name: memberName(g),
      type: serializeType(g.getReturnType(), node, g.getReturnTypeNode()),
      isOptional: false,
      isReadonly: true,
    });
  }
  for (const s of memberNode.getSetAccessors?.() ?? []) {
    const param = s.getParameters()[0];
    const setterType: SerializedType = param
      ? serializeType(param.getType(), node, param.getTypeNode())
      : { text: 'unknown' };
    const existing = ifaceAccessors.get(memberName(s));
    if (existing) {
      existing.isReadonly = false;
      if (setterType.text !== existing.type.text) existing.writeType = setterType;
    } else {
      ifaceAccessors.set(memberName(s), {
        name: memberName(s),
        type: setterType,
        isOptional: false,
        isReadonly: false,
      });
    }
  }
  for (const accessor of ifaceAccessors.values()) properties.push(accessor);

  // Group methods by name to merge overload signatures (getMethods() returns one node per overload)
  const methodMap = new Map<string, ApiInterfaceMethod>();
  for (const m of memberNode.getMethods()) {
    const methodName = memberName(m);
    const existing = methodMap.get(methodName);
    if (existing) {
      existing.signatures.push(...convertFunctionSignatures(m));
      // TypeScript requires all overload signatures of a method to share the same
      // optionality ("Overload signatures must all be optional or required"), so
      // every `hasQuestionToken()` here agrees and the merge operator is immaterial.
      existing.isOptional = existing.isOptional && m.hasQuestionToken();
    } else {
      methodMap.set(methodName, {
        name: methodName,
        signatures: convertFunctionSignatures(m),
        isOptional: m.hasQuestionToken(),
      });
    }
  }
  const methods: ApiInterfaceMethod[] = [...methodMap.values()];

  // Call / construct / index signatures are part of the object's public shape;
  // getProperties()/getMethods() do not surface them, so removing or changing one
  // would otherwise be invisible (a silent patch).
  const callSignatures = memberNode.getCallSignatures().map((s: Node) => convertSignatureFromNode(s));
  const constructSignatures = memberNode.getConstructSignatures().map((s: Node) => convertSignatureFromNode(s));
  const indexSignatures: ApiIndexSignature[] = memberNode.getIndexSignatures().map((ix: any) => ({
    keyType: ix.getKeyTypeNode()?.getText() ?? normalizeTypeText(boundedTypeText(ix.getKeyType()) ?? unprintableType().text),
    valueType: serializeType(ix.getReturnType(), node, ix.getReturnTypeNode()),
    isReadonly: ix.isReadonly(),
  }));

  return { properties, methods, callSignatures, constructSignatures, indexSignatures };
}

function convertInterface(name: string, node: Node): ApiInterfaceSymbol {
  if (!Node.isInterfaceDeclaration(node)) return { kind: 'interface', name, properties: [], methods: [], typeParameters: [] };

  const { properties, methods, callSignatures, constructSignatures, indexSignatures } =
    extractObjectMembers(node);

  // Heritage (`extends Base, Other`): inherited members are NOT flattened into
  // `properties`/`methods`, so record the clause text. A type-alias <-> interface
  // conversion can't be proven shape-equal from own members alone when the
  // interface inherits a base (the base may add required members).
  // Resolve the clause through the checker rather than slicing its source text, the
  // same path every other type text in a snapshot takes. Raw source would put author
  // formatting into the comparison, and `compare pkg@latest .` has printer-emitted
  // `.d.ts` on one side and hand-written source on the other. Syntactic printing fixes
  // that much but leaves heritage as the one position in the codebase where the
  // checker's normalizations do not apply: `Base<string | number>` vs
  // `Base<number | string>`, `Base<string[]>` vs `Base<Array<string>>` and an
  // explicitly-written generic default are the same type everywhere else and would
  // read as a swapped base here. A string literal type argument still carries its own
  // spacing, to the same extent it does anywhere else in a snapshot: `"a, b"` and
  // `"a,b"` stay distinct, while a run of whitespace inside the literal collapses,
  // because `normalizeTypeText` squeezes runs everywhere and a property annotation
  // loses that distinction too.
  const heritage = node.getExtends().map((e) => serializeType(e.getType(), node, e).text);

  return {
    kind: 'interface',
    name,
    properties,
    methods,
    typeParameters: convertTypeParams(node),
    callSignatures,
    constructSignatures,
    indexSignatures,
    heritage,
  };
}

function convertTypeAlias(name: string, node: Node): ApiTypeAliasSymbol {
  if (!Node.isTypeAliasDeclaration(node)) return { kind: 'type-alias', name, type: { text: 'unknown' }, typeParameters: [] };

  const result: ApiTypeAliasSymbol = {
    kind: 'type-alias',
    name,
    // EDGE-4: use node as context for getText()
    type: serializeType(node.getType(), node, node.getTypeNode()),
    typeParameters: convertTypeParams(node),
  };

  // A bare object-literal alias (`type X = { ... }`) is structurally an
  // interface. Capture its members so the classifier can diff it member-by-member
  // — an added required property then surfaces as a proven `required-property-added`
  // instead of an opaque whole-text `type-alias-changed`. Only a direct
  // TypeLiteral qualifies: unions, intersections, conditionals, mapped types, and
  // function-type aliases are NOT decomposed and keep their text comparison.
  const typeNode = node.getTypeNode();
  if (typeNode && Node.isTypeLiteral(typeNode)) {
    result.objectMembers = extractObjectMembers(typeNode);
  }

  return result;
}

function convertEnum(name: string, node: Node): ApiEnumSymbol {
  if (!Node.isEnumDeclaration(node)) return { kind: 'enum', name, members: [] };
  // `getValue()` is undefined for a member whose value the compiler does not treat as
  // a constant. That is not a gap to fill in: in an ambient enum (`declare enum`) a
  // member written without an initializer is a *computed* member, so the declaration
  // asserts no numeric value for it at all — `declare enum E { A }` does not promise
  // `E.A === 0`, and assigning it to `0` is a TS2322. Auto-numbering it here would
  // invent facts the declaration never stated. Declaration emit writes the values out
  // explicitly (`export enum E { A, B }` emits `declare enum E { A = 0, B = 1 }`), so
  // a published surface carries them and they resolve through `getValue()` normally.
  const members: ApiEnumMember[] = node.getMembers().map((m) => {
    const rawValue = m.getValue();
    return {
      name: memberName(m),
      value: rawValue !== undefined ? rawValue : undefined,
    };
  });
  return { kind: 'enum', name, members };
}

// A class with no explicit constructor and no heritage clause is definitely a
// fresh public zero-arg constructor. One with a heritage clause inherits its
// base's constructor instead — but we deliberately don't resolve *which*
// one: `getBaseClass()` only hands back the ancestor's declaration node as
// written, with no way to substitute in the derived class's actual type
// arguments (`class Derived extends Base<string>` needs `Base<T>`'s
// constructor instantiated at `T = string`, which a declaration node alone
// can't express), and some bases — a class expression, a mixin call
// expression — have no declaration node to walk to at all. Reading the
// ancestor's constructor node directly under those conditions produced wrong
// answers often enough that we now report the constructor as unknown instead
// and let the classifier skip the comparison; see `constructorUnknown` on
// ApiClassSymbol. `getExtends()` returns the heritage clause node itself, so
// its mere presence covers every base expression shape (name, generic
// instantiation, class expression, mixin call) without inspecting what's
// inside it. `implements` does not affect the constructor and is not
// consulted here.
function hasHeritageClause(node: ClassDeclaration): boolean {
  return node.getExtends() !== undefined;
}

function convertClass(name: string, node: Node): ApiClassSymbol {
  if (!Node.isClassDeclaration(node)) return { kind: 'class', name, constructorSignatures: [], methods: [], properties: [], typeParameters: [] };

  // getConstructors() returns only the implementation signature when one exists;
  // overload signatures then live on getOverloads(). Extract each overload
  // separately (as we do for function overloads) so callers see the real public
  // arities, otherwise an overload's required params look optional via the
  // merged implementation sig.
  // Ambient declarations (`declare class`, .d.ts) have no implementation node,
  // so getConstructors() already returns every overload as its own node, calling
  // getOverloads() on each of those would re-return the whole group (including
  // itself) and double-count. getOverloads() is therefore only consulted when
  // there's exactly one constructor node, i.e. it might be an implementation
  // collapsing real overloads; with 0 or 2+ nodes there's nothing to expand.
  const ownCtorNodes = node.getConstructors();
  // No explicit constructor, but a heritage clause means the *real* constructor
  // is inherited from a base we can't safely resolve (see hasHeritageClause).
  const constructorUnknown = ownCtorNodes.length === 0 && hasHeritageClause(node);
  const ctorSigNodes = ownCtorNodes.length === 1
    ? (ownCtorNodes[0].getOverloads().length > 0 ? ownCtorNodes[0].getOverloads() : ownCtorNodes)
    : ownCtorNodes;
  // A class with no explicit constructor and no heritage clause still gets one
  // implicit zero-arg signature here (matching an explicit `constructor() {}`),
  // so comparing constructorSignatures.length across snapshots doesn't see
  // "no constructor -> explicit public constructor()" as an added overload.
  // When constructorUnknown is true this placeholder is never compared (the
  // classifier skips it outright), so its exact shape doesn't matter.
  const ctors = ownCtorNodes.length > 0
    ? ctorSigNodes.map((s) => convertFunctionSignatures(s)[0] ?? { parameters: [], returnType: { text: 'void' }, typeParameters: [] })
    : [{ parameters: [], returnType: { text: 'void' }, typeParameters: [] }];

  const ownCtorNode = ownCtorNodes[0];
  const constructorVisibility: ApiClassSymbol['constructorVisibility'] = ownCtorNode
    ? ownCtorNode.hasModifier(SyntaxKind.PrivateKeyword)
      ? 'private'
      : ownCtorNode.hasModifier(SyntaxKind.ProtectedKeyword)
        ? 'protected'
        : 'public'
    : 'public';

  // Group methods by name to merge overload signatures (getMethods() returns one node per overload)
  const classMethodMap = new Map<string, { name: string; signatures: ApiFunctionSignature[]; isStatic: boolean }>();
  for (const m of node.getMethods()) {
    if (
      m.hasModifier(SyntaxKind.PrivateKeyword) ||
      m.hasModifier(SyntaxKind.ProtectedKeyword) ||
      m.getName().startsWith('#')
    ) continue;
    const methodName = memberName(m);
    const methodKey = `${m.isStatic() ? 'static' : 'instance'}:${methodName}`;
    const existing = classMethodMap.get(methodKey);
    if (existing) {
      existing.signatures.push(...convertFunctionSignatures(m));
    } else {
      classMethodMap.set(methodKey, {
        name: methodName,
        signatures: convertFunctionSignatures(m),
        isStatic: m.isStatic(),
      });
    }
  }
  const methods = [...classMethodMap.values()];

  // Private and protected members are excluded from the surface above, one filter
  // per member kind, which erases the fact that the class has any. That fact is what
  // makes the class nominal — a consumer cannot write an object literal that
  // satisfies it — so record it before the members are dropped. Static members are
  // not counted: a structural implementation is checked against the instance type.
  // Neither is the constructor itself; a `private constructor` stops `new`, not
  // assignment, and its visibility is already recorded separately.
  const nonPublicMember = (m: {
    hasModifier?: (kind: SyntaxKind) => boolean;
    getName?: () => string;
    isStatic?: () => boolean;
  }): boolean =>
    !(m.isStatic?.() ?? false) &&
    ((m.hasModifier?.(SyntaxKind.PrivateKeyword) ?? false) ||
      (m.hasModifier?.(SyntaxKind.ProtectedKeyword) ?? false) ||
      (m.getName?.().startsWith('#') ?? false));
  const hasNonPublicMembers =
    node.getMembers().some((m) => !Node.isConstructorDeclaration(m) && nonPublicMember(m)) ||
    node.getConstructors().some((c) => c.getParameters().some((p) => nonPublicMember(p)));

  const properties = node.getProperties()
    .filter((p) =>
      !p.hasModifier(SyntaxKind.PrivateKeyword) &&
      !p.hasModifier(SyntaxKind.ProtectedKeyword) &&
      !p.getName().startsWith('#'),
    )
    .map((p) => ({
      name: memberName(p),
      // EDGE-4: use node as context for getText()
      type: serializeType(p.getType(), node, p.getTypeNode()),
      isOptional: p.hasQuestionToken(),
      isReadonly: p.isReadonly(),
      isStatic: p.isStatic(),
    }));

  // Constructor parameter properties (`constructor(public x: string)`) declare
  // public instance members that getProperties() does not surface. Only public
  // ones reach the API surface; private/protected are excluded like fields are.
  for (const ctor of node.getConstructors()) {
    for (const p of ctor.getParameters()) {
      const isParamProperty =
        p.hasModifier(SyntaxKind.PublicKeyword) ||
        p.hasModifier(SyntaxKind.PrivateKeyword) ||
        p.hasModifier(SyntaxKind.ProtectedKeyword) ||
        p.hasModifier(SyntaxKind.ReadonlyKeyword);
      if (!isParamProperty) continue;
      if (p.hasModifier(SyntaxKind.PrivateKeyword) || p.hasModifier(SyntaxKind.ProtectedKeyword)) continue;
      properties.push({
        name: p.getName(),
        type: serializeType(p.getType(), node, p.getTypeNode()),
        isOptional: p.hasQuestionToken(),
        isReadonly: p.isReadonly(),
        isStatic: false,
      });
    }
  }

  // Get/set accessors define public members too. Model each name once: a
  // get-only accessor is readonly, a get+set pair is mutable, and a set-only
  // accessor takes its type from the setter parameter. Private/protected/`#`
  // accessors are not part of the public surface.
  const accessors = new Map<string, { name: string; type: SerializedType; writeType?: SerializedType; isOptional: boolean; isReadonly: boolean; isStatic: boolean }>();
  for (const g of node.getGetAccessors()) {
    if (
      g.hasModifier(SyntaxKind.PrivateKeyword) ||
      g.hasModifier(SyntaxKind.ProtectedKeyword) ||
      g.getName().startsWith('#')
    ) continue;
    accessors.set(`${g.isStatic() ? 'static' : 'instance'}:${memberName(g)}`, {
      name: memberName(g),
      type: serializeType(g.getReturnType(), node, g.getReturnTypeNode()),
      isOptional: false,
      isReadonly: true,
      isStatic: g.isStatic(),
    });
  }
  for (const s of node.getSetAccessors()) {
    if (
      s.hasModifier(SyntaxKind.PrivateKeyword) ||
      s.hasModifier(SyntaxKind.ProtectedKeyword) ||
      s.getName().startsWith('#')
    ) continue;
    const key = `${s.isStatic() ? 'static' : 'instance'}:${memberName(s)}`;
    const param = s.getParameters()[0];
    const setterType: SerializedType = param
      ? serializeType(param.getType(), node, param.getTypeNode())
      : { text: 'unknown' };
    const existing = accessors.get(key);
    if (existing) {
      existing.isReadonly = false;
      // A get/set pair can have distinct read/write types. Record the write
      // (setter) type only when it differs, so a set-only narrowing surfaces
      // even though the getter type is unchanged.
      if (setterType.text !== existing.type.text) existing.writeType = setterType;
    } else {
      accessors.set(key, {
        name: memberName(s),
        type: setterType,
        isOptional: false,
        isReadonly: false,
        isStatic: s.isStatic(),
      });
    }
  }
  for (const accessor of accessors.values()) properties.push(accessor);

  // A base the classifier can resolve is what tells a member moved onto one from a
  // member that left the surface, and an interface extending a class needs the class
  // read the same way. Resolved through the checker like the interface field, so the
  // two are comparable; `getExtends()` on a class returns the single clause node or
  // undefined, where an interface returns a list.
  const extendsClause = node.getExtends();
  const heritage = extendsClause ? [serializeType(extendsClause.getType(), node, extendsClause).text] : [];

  // A class may declare `[key: string]: T`, and an interface extending it inherits
  // that. Neither `getMembers()` nor a `getIndexSignatures()` accessor reports one on
  // a class, so ask the checker for the instance type's index types instead. Only
  // existence is kept: nothing compares a class's index signature, and what needs
  // answering is whether a base that was dropped carried one.
  const instanceType = node.getType();
  const hasIndexSignature =
    instanceType.getStringIndexType() !== undefined || instanceType.getNumberIndexType() !== undefined;

  return {
    kind: 'class',
    name,
    constructorSignatures: ctors,
    constructorVisibility,
    constructorUnknown: constructorUnknown || undefined,
    methods,
    properties,
    typeParameters: convertTypeParams(node),
    heritage,
    hasNonPublicMembers,
    hasIndexSignature,
  };
}

function convertVariable(name: string, node: Node): ApiVariableSymbol {
  return {
    kind: 'variable',
    name,
    // EDGE-4: use node as context for getText()
    type: serializeType(node.getType(), node, (node as { getTypeNode?: () => Node | undefined }).getTypeNode?.()),
  };
}
