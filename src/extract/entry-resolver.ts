import { ts, type Project, type SourceFile } from 'ts-morph';
import path from 'path';
import fs from 'fs';

// Error.cause survives extraction in a worker. Only the actual absence
// of declared root files qualifies, never a compiler or loader failure.
export const MISSING_DECLARATIONS = 'semver-checks:missing-root-declarations';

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

// A tarball's project loads declarations only, so one that ships nothing but source
// has it added here, on demand.
function findFile(project: Project, file: string, published: boolean): SourceFile | undefined {
  return project.getSourceFile(file) ?? (published ? project.addSourceFileAtPathIfExists(file) : undefined);
}

// First candidate that resolves to a working-tree source file (dist mapped to src).
// Preferred over the declared .d.ts so a stale/unbuilt dist never masks source
// changes (see the resolveEntries fallback ordering).
function resolveMappedSource(
  project: Project,
  projectPath: string,
  candidates: string[],
  published: boolean,
): SourceFile | undefined {
  for (const tp of candidates) {
    const f = findFile(project, path.join(projectPath, declToSrc(tp)), published);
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
  published: boolean,
): SourceFile | undefined {
  for (const tp of candidates) {
    const f = findFile(project, path.join(projectPath, tp), published);
    if (f) return f;
  }
  return undefined;
}

// What the compiler finds behind a runtime target: the declaration next to it or, when
// a tarball ships no declaration there, the source next to it.
function resolveSubstituted(project: Project, projectPath: string, candidates: string[]): SourceFile | undefined {
  for (const dts of candidates) {
    for (const file of [dts, dts.replace(/\.d\.([cm]?ts)$/, '.$1'), dts.replace(/\.d\.ts$/, '.tsx')]) {
      const found = findFile(project, path.join(projectPath, file), true);
      if (found) return found;
    }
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
  const notApplied: string[] = [];
  const visit = (v: unknown): void => {
    if (typeof v === 'string') {
      if (isDtsPath(v)) out.push(v);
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
  // Runtime targets are read the way the compiler does it for an `import`: the first
  // condition that applies wins, in written order. The others are a last resort.
  const APPLIED_CONDS = ['types', 'import', 'node', 'default'];
  const substitute = (v: unknown, applies: boolean): void => {
    if (typeof v === 'string') {
      const d = isDtsPath(v) ? null : dtsForJs(v);
      if (d) (applies ? substituted : notApplied).push(d);
    } else if (Array.isArray(v)) {
      for (const item of v) substitute(item, applies);
    } else if (v && typeof v === 'object') {
      for (const [k, cv] of Object.entries(v)) {
        substitute(cv, applies && (APPLIED_CONDS.includes(k) || (k.startsWith('types@') && typesConditionApplies(k))));
      }
    }
  };
  visit(value);
  if (allowSubstitution) substitute(value, true);
  const seen = new Set<string>();
  const deduped = (paths: string[]): string[] => paths.filter((p) => (seen.has(p) ? false : (seen.add(p), true)));
  const dedupedDtsFirst = (paths: string[]): string[] =>
    deduped([...paths.filter((p) => p.endsWith('.d.ts')), ...paths.filter((p) => !p.endsWith('.d.ts'))]);
  return { declared: [...deduped(leading), ...dedupedDtsFirst(out)], substituted: deduped([...substituted, ...notApplied]) };
}

// Resolve one or more entry source files keyed by export subpath ('.' for root).
// Honors an explicit `entry` (single file or list), then a package.json "exports"
// map (multiple subpaths), then falls back to conventional single-entry layouts.
export function resolveEntries(
  project: Project,
  projectPath: string,
  entry?: string | string[],
  published = false,
): Record<string, SourceFile> {
  // Explicit entry/entries take precedence. A single string maps to the root '.';
  // a list is keyed by each relative file path so distinct entries stay separate.
  if (entry !== undefined) {
    const entries = Array.isArray(entry) ? entry : [entry];
    const result: Record<string, SourceFile> = {};
    for (const e of entries) {
      const file = findFile(project, path.join(projectPath, e), published);
      if (!file) throw new Error(`Entry file not found: ${e}`);
      result[entries.length === 1 ? '.' : e] = file;
    }
    return result;
  }

  // Auto-detect from package.json
  let rootCandidates: string[] = [];
  let explicitRoot = false;
  // A working tree is analyzed from its source, so extension substitution is only
  // offered to a published tarball. Same test the root fallback below uses, so the
  // two cannot disagree about which kind of tree this is. A tarball that ships its
  // `src/` next to `dist/` (openai, @trpc/server) is still a tarball: consumers get
  // the declarations its `exports` map names, never the source.
  const hasWorkingTreeSource = !published && Boolean(
    project.getSourceFile(path.join(projectPath, 'src', 'index.ts')) ??
      project.getSourceFile(path.join(projectPath, 'index.ts')),
  );
  const raw = (candidates: string[]) => resolveRawDecl(project, projectPath, candidates, published);
  const mapped = (candidates: string[]) => resolveMappedSource(project, projectPath, candidates, published);
  // Declared paths come first. When none was published the compiler moves on to the next
  // condition, so what sits behind a runtime target beats source mapped from a missing path.
  const resolveDeclared = (declared: string[], substituted: string[] = []): SourceFile | undefined =>
    published
      ? raw(declared) ?? resolveSubstituted(project, projectPath, substituted) ?? mapped([...declared, ...substituted])
      : mapped(declared) ?? raw(declared) ?? mapped(substituted) ?? raw(substituted);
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
        const file = resolveDeclared(declared, substituted);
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
    rootCandidates = [...dtsFirst(gathered), ...rootExports.substituted];
    explicitRoot = gathered.length > 0;

    // Source layout (working tree): map the declared path back to its source.
    // A published package answers with the declared path itself.
    const fromSource = published
      ? resolveDeclared(dtsFirst(gathered), rootExports.substituted)
      : resolveMappedSource(project, projectPath, rootCandidates, published);
    if (fromSource) return { '.': fromSource };
  } catch {}

  // Fallback to real source before the declared .d.ts: a working tree with a
  // stale or unbuilt dist/ would otherwise be analyzed from its outdated
  // declarations, silently masking source-only API changes. Skipped when `exports`
  // is a subpath map without a `.` root — that package has no public root entry, so
  // an internal `src/index.ts` must not be fabricated into one (it would invent a
  // non-exported surface, and across versions a spurious entrypoint-added/removed).
  const conventional = (...files: string[]): SourceFile | undefined => {
    if (exportsSubpathsWithoutRoot) return undefined;
    for (const f of files) {
      const found = findFile(project, path.join(projectPath, f), published);
      if (found) return found;
    }
    return undefined;
  };
  const source = () => conventional('src/index.ts', 'index.ts');

  // The declared types entry itself. Published npm tarballs ship their
  // declarations, so for them this comes before any source.
  const declared = () => resolveRawDecl(project, projectPath, rootCandidates, published);

  // Conventional root declaration. Packages with no `exports`/`types` fields (older
  // single-file libs like chalk 4.x's `{ "main": "source" }`, or a bare-string
  // `"exports": "./index.js"`) still ship an `index.d.ts` at the root. The
  // synthesized tsconfig already loaded it, so a direct lookup resolves it.
  // Skipped when `exports` is a subpath map without a `.` root: that package has no
  // public root entry, so a root index.d.ts is an internal file, not the surface.
  const conventionalDecl = () => conventional('index.d.ts', 'index.d.mts', 'index.d.cts');

  for (const find of published ? [declared, conventionalDecl, source] : [source, declared, conventionalDecl]) {
    const file = find();
    if (file) return { '.': file };
  }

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

  const missing = explicitRoot &&
    [...rootCandidates, 'index.d.ts', 'index.d.mts', 'index.d.cts', 'index.ts', 'src/index.ts']
      .every(candidate => !fs.existsSync(path.join(projectPath, candidate)) &&
        !fs.existsSync(path.join(projectPath, declToSrc(candidate))));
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
    missing ? { cause: MISSING_DECLARATIONS } : undefined,
  );
}
