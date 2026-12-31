import { recordReexports } from './reexports.js';
import { bridgeExports } from './export-bridges.js';
import { isReadonlySymbol, probePropertyReads } from './property-reads.js';
import { probeCalls } from './call-probes.js';
import { finishCallbackReads, withParameterReads } from './parameter-reads.js';
import { probeConstraints } from './constraint-probes.js';
import { Project, Type, Node, SyntaxKind, DiagnosticCategory, ts } from 'ts-morph';
import type { SourceFile, ModuleDeclaration, ClassDeclaration, InterfaceDeclaration, Symbol as MorphSymbol } from 'ts-morph';
import path from 'path';
import fs from 'fs';
import { resolveEntries } from './entry-resolver.js';
import { normalizeTypeText, serializeType, boundedTypeText, unprintableType } from './type-serializer.js';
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
import { isUnresolved, pathSegment } from './api-snapshot.js';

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

export function extractFromPath(projectPath: string, entry?: string | string[], published = false): ApiSnapshot {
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
    .filter((d) => !DEPRECATED_OPTION_CODES.has(d.getCode()))
    // TS18003 "No inputs were found": a tarball without declarations, whose source
    // `resolveEntries` adds below.
    .filter((d) => !(published && d.getCode() === 18003));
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

  const entryFiles = resolveEntries(project, projectPath, entry, published);
  const entrypoints: Record<string, Record<string, ApiSymbol>> = {};
  const byFile = new Map<SourceFile, Record<string, ApiSymbol>>();
  for (const [subpath, file] of Object.entries(entryFiles)) {
    currentEntry = file;
    currentRoot = projectPath;
    entryExports = new Map();
    listedAt = new Map();
    const own = byFile.get(file) ?? collectFileExports(file);
    byFile.set(file, own);
    entrypoints[subpath] = Object.values(own).some((s) => !isUnresolved(s))
      ? own : { ...own, ...collectAmbientModuleExports(project, file, projectPath) };
  }

  finishCallbackReads(project);
  probePropertyReads(project, entryFiles, { entrypoints });
  probeConstraints(project, projectPath, entryFiles, { entrypoints });
  probeCalls(project, projectPath, entryFiles, { entrypoints });
  const snapshot: ApiSnapshot = { entrypoints };
  for (const [key, file] of Object.entries(entryFiles)) recordReexports(snapshot, key, file);
  return snapshot;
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

// One declaration reached through several names or entry points yields one object,
// so the classifier can tell an alias from a second declaration and report a change
// once. `structuredClone` keeps that identity on the way out of the worker.
const convertedSymbols = new WeakMap<Node, Map<string, ApiSymbol>>();
function sharedSymbol<T extends ApiSymbol | null>(node: Node, key: string, build: () => T): T {
  let byKey = convertedSymbols.get(node);
  if (!byKey) convertedSymbols.set(node, (byKey = new Map()));
  const known = byKey.get(key);
  if (known) return known as T;
  const built = build();
  if (built) byKey.set(key, built);
  return built;
}

// Files that re-export each other as namespaces have no end to follow, so one is listed
// once per entry point and every repeat points to that listing with `sameAs`. Only a
// file that leads to no repeat reads the same everywhere and is kept between entries.
const fileExports = new WeakMap<SourceFile, Record<string, ApiSymbol>>();
let listedAt = new Map<SourceFile, string[]>();
let repeats = 0;
// What a `declare module` block adds depends on the files an entry point loads, so a
// listing that met one is only kept for that entry.
let currentEntry: SourceFile;
let currentRoot: string;
let entryExports = new Map<SourceFile, Record<string, ApiSymbol>>();
let augmented = 0;
function collectFileExports(file: SourceFile, enclosing: Map<Node, string[]> = new Map(), at: string[] = []): Record<string, ApiSymbol> {
  if (entryExports.has(file)) augmented++;
  const known = fileExports.get(file) ?? entryExports.get(file);
  if (known) return known;
  const [before, beforeAugmented] = [repeats, augmented];
  const symbols = collectContainerExports(file, enclosing, at);
  if (repeats === before) (augmented === beforeAugmented ? fileExports : entryExports).set(file, symbols);
  else listedAt.set(file, at);
  return symbols;
}

// Collect exported declarations from a source file OR a namespace/module body.
// Both expose getExportedDeclarations(), so namespace bodies are handled by the
// same logic recursively (see the namespace-side branch below).
// `enclosing` holds the declarations on the current recursion path, each with the path
// of names that leads to it, and `at` is the one of this container. A namespace can
// list itself among its exports (`namespace foo { export { foo as default, foo } }`
// merged with `function foo`), and walking into it again would never end. Only the
// path is tracked, not every namespace seen, so the same namespace reached under
// two different names still gets its members listed under both.
function collectContainerExports(
  container: SourceFile | ModuleDeclaration,
  enclosing: Map<Node, string[]> = new Map(),
  at: string[] = [],
): Record<string, ApiSymbol> {
  const result: Record<string, ApiSymbol> = {};

  const exportedDeclarations = new Map<string, Node[]>(container.getExportedDeclarations());
  if (Node.isSourceFile(container)) bridgeExports(container, exportedDeclarations);

  for (const [exported, declarations] of exportedDeclarations) {
    if (declarations.length === 0) continue;
    const name = pathSegment(exported);

    // A single name can resolve to multiple declarations (declaration merging) —
    // e.g. a function or class merged with a same-named namespace. Process the
    // value side and the namespace side separately so neither is dropped.
    // `export * as ns from './x'` resolves to the file itself, another namespace.
    const isNamespace = (d: Node): d is ModuleDeclaration | SourceFile => Node.isModuleDeclaration(d) || Node.isSourceFile(d);
    const moduleDecls = declarations.filter(isNamespace);
    const valueDecls = withoutAugmentations(declarations.filter((d) => !isNamespace(d)));
    const added = valueDecls.filter(isAugmentation).map((d) => `|${d.getSourceFile().getFilePath()}`).join('');

    // `interface Foo` and `const Foo` are two exports under one name. The type keeps
    // the name and the value is listed as `typeof Foo`, whichever is written first.
    const typeSide = valueDecls.filter((d) => Node.isInterfaceDeclaration(d) || Node.isTypeAliasDeclaration(d));
    const valueSide = valueDecls.filter((d) => Node.isVariableDeclaration(d) || Node.isFunctionDeclaration(d));
    const halves: Array<[string, Node[]]> = typeSide.length > 0 && valueSide.length > 0
      ? [[name, typeSide], [`typeof ${name}`, valueSide]]
      : [[name, valueDecls]];
    for (const [key, decls] of halves) {
      const converted = decls.length > 0 ? sharedSymbol(decls[0], name + added, () => convertValue(name, decls)) : null;
      if (!converted) continue;
      const flags: { typeOnly?: true; valueExport?: true; openEnded?: true } = {};
      if (
        (converted.kind === 'interface' || converted.kind === 'type-alias') &&
        declarations.every(
          (d) =>
            Node.isInterfaceDeclaration(d) ||
            Node.isTypeAliasDeclaration(d) ||
            (Node.isModuleDeclaration(d) && !d.getSymbol()?.hasFlags(ts.SymbolFlags.ValueModule)),
        )
      ) {
        flags.typeOnly = true;
      }

      if (converted.kind === 'class' || converted.kind === 'function' ||
          converted.kind === 'variable' || converted.kind === 'enum') {
        const value = exportedAsValue(container, exported);
        if (value) flags.valueExport = true;
        else if (value === false && converted.kind === 'class') flags.typeOnly = true;
      }
      // `const f: { (x: string): void; version: string }` is read as a function, so
      // its properties are listed the way a merged namespace lists its members.
      const callable = converted.kind === 'function' && Node.isVariableDeclaration(decls[0]);
      if (callable && (hasIndexSignature(decls[0]) || needsMissingPackage(decls[0].getSourceFile()))) flags.openEnded = true;
      result[key] = sharedSymbol(decls[0], `${name}|${Object.keys(flags)}${added}`,
        () => ({ ...converted, ...flags }) as ApiSymbol);
      if (callable) {
        for (const member of callableProperties(decls[0])) result[`${name}.${pathSegment(member.name)}`] = member;
      }
    }

    // Namespace side: recurse into each namespace body.
    if (moduleDecls.length > 0) {
      const nsSymbols: Record<string, ApiSymbol> = {};
      const [before, beforeAugmented] = [repeats, augmented];
      // Every block of a namespace merged across several `declare namespace`
      // blocks is the same container, so all of them go on the path at once.
      const onPath = [container, ...(container.getSymbol()?.getDeclarations() ?? [])].filter((d) => !enclosing.has(d));
      for (const d of onPath) enclosing.set(d, at);
      // A `declare module` block augmenting a file is already merged into its exports.
      const file = moduleDecls.find((d) => Node.isSourceFile(d)) as SourceFile | undefined;
      // Another package's module is that package's surface, not this one's.
      const foreign = file?.isInNodeModules() && !container.getSourceFile().isInNodeModules();
      const looped = moduleDecls.find((d) => enclosing.has(d));
      const sameAs = looped ? enclosing.get(looped) : file && listedAt.get(file);
      const path = [...at, name];
      if (sameAs !== undefined) repeats++;
      else for (const md of file ? (foreign ? [] : [file]) : moduleDecls) {
        Object.assign(nsSymbols, Node.isSourceFile(md)
          ? collectFileExports(md, enclosing, path)
          : collectContainerExports(md, enclosing, path));
      }
      for (const d of onPath) enclosing.delete(d);
      if (name in result) {
        // Merged with a value (function/class/...): flatten namespace members as
        // `name.child` so they aren't shadowed by the value symbol.
        for (const [childName, childSym] of Object.entries(nsSymbols)) {
          result[`${name}.${childName}`] = childSym;
        }
      } else {
        const build = (): ApiSymbol =>
          ({ kind: 'namespace', name, symbols: nsSymbols, ...(sameAs === undefined ? {} : { sameAs }), ...(foreign ? { external: true as const } : {}),
            ...(file && hasUnresolvedStar(file) ? { openEnded: true as const } : {}) });
        result[name] = repeats > before ? build() : sharedSymbol(file ?? moduleDecls[0],
          `${name}|namespace${augmented > beforeAugmented ? currentEntry.getFilePath() : ''}`, build);
      }
    }
  }

  // The checker keeps the name of an export it cannot resolve, however many files and
  // renames lead to the missing package. Only a star leaves no trace.
  const module = container.getSymbol()?.compilerSymbol;
  const checker = container.getProject().getTypeChecker().compilerObject;
  for (const exported of module ? checker.getExportsOfModule(module) : []) {
    const name = pathSegment(exported.name);
    result[name] ??= { kind: 'variable', name, type: { text: 'any' }, unresolved: true };
  }
  return result;
}

function hasUnresolvedStar(file: SourceFile, seen = new Set<SourceFile>()): boolean {
  if (seen.has(file)) return false;
  seen.add(file);
  return file.getExportDeclarations().some((link) => {
    if (!link.isNamespaceExport() || link.getNamespaceExport() || !link.hasModuleSpecifier()) return false;
    const target = link.getModuleSpecifierSourceFile();
    return target ? hasUnresolvedStar(target, seen) : !link.getModuleSpecifier()!.getSymbol();
  });
}

// Every declaration file of a package is loaded, so an interface also shows what an
// optional file such as `react/canary` adds to it with `declare module 'react'`. A
// consumer who does not import that file never sees those members. A file loaded with
// the entry point is not optional.
function isAugmentation(d: Node): boolean {
  return ts.isExternalModule(d.getSourceFile().compilerNode) &&
    d.getAncestors().some((a) => Node.isModuleDeclaration(a) && ambientModuleName(a) !== null);
}

function withoutAugmentations(declarations: Node[]): Node[] {
  // The entry file's own export list leaves out what other files merge into it.
  const extendable = declarations.find((d) => Node.isInterfaceDeclaration(d) || Node.isClassDeclaration(d));
  const merged = extendable?.getType().getSymbol()?.getDeclarations().filter((d) => !declarations.includes(d) && isAugmentation(d)) ?? [];
  const all = [...declarations, ...merged];
  if (!all.some(isAugmentation)) return all;
  augmented++;
  const own = all.filter((d) => !isAugmentation(d) || loadedWith(currentEntry).has(d.getSourceFile()));
  // A type that only optional files declare is read from the first of them.
  return own.length > 0 ? own : declarations.filter((d) => d.getSourceFile() === declarations[0].getSourceFile());
}

function hasIndexSignature(declaration: Node): boolean {
  const checker = declaration.getProject().getTypeChecker().compilerObject;
  return checker.getIndexInfosOfType(declaration.getType().compilerType).length > 0;
}

// Whether a file, or one it loads, imports from a package that did not resolve. The type
// of a callable constant can then lack properties in more ways than are worth tracing.
const missingPackage = new WeakMap<SourceFile, boolean>();
function needsMissingPackage(file: SourceFile): boolean {
  let missing = missingPackage.get(file);
  if (missing === undefined) {
    missing = [...loadedWith(file)].some((f) => f.getImportStringLiterals().some((spec) =>
      !spec.getLiteralValue().startsWith('.') && !spec.getSymbol()));
    missingPackage.set(file, missing);
  }
  return missing;
}

const loadedFiles = new WeakMap<SourceFile, Set<SourceFile>>();
function loadedWith(root: SourceFile): Set<SourceFile> {
  let loaded = loadedFiles.get(root);
  if (loaded) return loaded;
  loadedFiles.set(root, (loaded = new Set([root])));
  const links = fileLinks(root.getProject());
  for (const next of loaded) for (const target of links.get(pathKey(next)) ?? []) loaded.add(target);
  return loaded;
}

// Imports, `import()` types and both kinds of `/// <reference>` load a file. The compiler
// records which file asked for which, but keeps the record out of its public types.
const projectLinks = new WeakMap<Project, Map<string, SourceFile[]>>();
const pathKey = (file: SourceFile): string => (file.compilerNode as ts.SourceFile & { path: string }).path;
function fileLinks(project: Project): Map<string, SourceFile[]> {
  let links = projectLinks.get(project);
  if (links) return links;
  projectLinks.set(project, (links = new Map()));
  const reasons = (project.getProgram().compilerObject as ts.Program & {
    getFileIncludeReasons(): Map<string, Array<{ file?: string }>>;
  }).getFileIncludeReasons();
  const add = (from: string, target: SourceFile): void => void links.set(from, [...(links.get(from) ?? []), target]);
  const name = readPackageName(currentRoot);
  // A package that calls itself by name resolves fully only once it is installed, so the
  // compiler is shown the files where an installation would put them.
  const host = project.getModuleResolutionHost();
  const installed = `/__installed__/node_modules/${name}`;
  const real = (file: string): string => file.startsWith(`${installed}/`) ? path.join(currentRoot, file.slice(installed.length)) : file;
  for (const target of project.getSourceFiles()) {
    if (target.isInNodeModules()) continue;
    for (const { file } of reasons.get(pathKey(target)) ?? []) if (file) add(file, target);
    for (const specifier of [...target.getTypeReferenceDirectives().map((r) => r.getFileName()),
      ...target.getImportStringLiterals().map((s) => s.getLiteralValue())]) {
      if (specifier !== name && !specifier.startsWith(`${name}/`)) continue;
      const own = ts.resolveModuleName(specifier, '/__installed__/index.ts', project.getCompilerOptions(), {
        fileExists: (f) => host.fileExists(real(f)), readFile: (f) => host.readFile(real(f)),
      }).resolvedModule;
      const file = own && project.getSourceFile(real(own.resolvedFileName));
      if (file) add(pathKey(target), file);
    }
  }
  return links;
}

function convertValue(name: string, valueDecls: Node[]): ApiSymbol | null {
  // Value side: overloaded functions produce multiple FunctionDeclaration nodes.
  const fnDecls = valueDecls.filter((d) => Node.isFunctionDeclaration(d));
  if (fnDecls.length > 1) {
    const overloads = fnDecls.filter((d) => (d as any).isOverload?.());
    const sigDecls = overloads.length > 0 ? overloads : fnDecls.slice(0, 1);
    const signatures = sigDecls.flatMap((d) => convertFunctionSignatures(d));
    return { kind: 'function', name, signatures };
  }
  // `interface C` merged into `class C` adds instance members, whichever comes first.
  const primary = valueDecls.find((d) => Node.isClassDeclaration(d)) ?? valueDecls[0];
  try {
    const symbol = convertDeclaration(name, primary);
    if (symbol?.kind !== 'interface' && symbol?.kind !== 'class') return symbol;
    const blocks = valueDecls.filter((d) => d !== primary && Node.isInterfaceDeclaration(d));
    return blocks.length ? mergeInterfaceBlocks(symbol, blocks.map((d) => convertInterface(name, d))) : symbol;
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
    const typeNode = Node.isTypeAliasDeclaration(primary) ? primary.getTypeNode() : undefined;
    return {
      kind: 'type-alias',
      name,
      type: unprintableType(typeNode ?? primary),
      typeParameters: convertTypeParams(primary),
    };
  }
}

// Every block of a merged interface declares part of one type. A repeated property
// must have the same type in each block; overloads of later blocks come first.
function mergeInterfaceBlocks<T extends ApiInterfaceSymbol | ApiClassSymbol>(target: T, blocks: ApiInterfaceSymbol[]): T {
  const isStatic = target.kind === 'class' ? { isStatic: false } : {};
  const merged = { ...target, properties: [...target.properties], methods: [...target.methods] } as T;
  const properties = merged.properties as Array<ApiInterfaceProperty & { isStatic?: boolean }>;
  const methods = merged.methods as Array<ApiInterfaceMethod & { isStatic?: boolean }>;
  for (const block of blocks) {
    for (const p of block.properties) {
      if (!properties.some((known) => known.name === p.name && !known.isStatic)) properties.push({ ...p, ...isStatic });
    }
    for (const m of block.methods) {
      const at = methods.findIndex((known) => known.name === m.name && !known.isStatic);
      if (at < 0) methods.push({ ...m, ...isStatic });
      else methods[at] = { ...methods[at], signatures: [...m.signatures, ...methods[at].signatures] };
    }
    merged.heritage = [...new Set([...(merged.heritage ?? []), ...(block.heritage ?? [])])];
    if (block.inheritedMembers) {
      merged.inheritedMembers = [...new Set([...(merged.inheritedMembers ?? []), ...block.inheritedMembers])].sort();
    }
    merged.callSignatures = [...(block.callSignatures ?? []), ...(merged.callSignatures ?? [])];
    merged.constructSignatures = [...(block.constructSignatures ?? []), ...(merged.constructSignatures ?? [])];
    merged.indexSignatures = [...(merged.indexSignatures ?? []), ...(block.indexSignatures ?? [])];
  }
  return merged;
}

// Symbol IDs are local to a compiler run, and `#x` is only readable inside its class.
// A string key can start with `#` too, so the declaration decides.
function isHidden(p: MorphSymbol): boolean {
  return p.getName().startsWith('__@') || p.getDeclarations().some((d) => d.getFirstChildByKind(SyntaxKind.PrivateIdentifier));
}

function isInstantiated(p: MorphSymbol): boolean {
  return p.getDeclarations().every((d) => (d.compilerNode as ts.Node & { symbol?: ts.Symbol }).symbol !== p.compilerSymbol);
}

function callableProperties(node: Node): ApiSymbol[] {
  // Members of a named or mapped type are listed too: moving an inline type into an
  // alias, an interface or a class must not look like a removal.
  return node.getType().getProperties().filter((p) => !isHidden(p) && !p.getDeclarations().some((d) =>
    ts.getCombinedModifierFlags(d.compilerNode as ts.Declaration) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected))).map((p): ApiSymbol => {
    const name = p.getName();
    if (p.getDeclarations().some((d) => d.getSourceFile().isInNodeModules())) {
      return { kind: 'variable', name, type: { text: 'unknown' }, external: true };
    }
    return sharedSymbol<ApiSymbol>(node, `${name}|property`, () => {
      const propType = p.getTypeAtLocation(node);
      const declaration = p.getValueDeclaration() as { getTypeNode?: () => Node | undefined } | undefined;
      const flags = { ...(isReadonlySymbol(p.compilerSymbol) ? { isReadonly: true as const } : {}), valueExport: true as const };
      const checker = node.getProject().getTypeChecker().compilerObject;
      const calls = propType.getCallSignatures();
      if (calls.length > 0) {
        const symbol = convertFunctionType(name, propType, node);
        const signatures = symbol.signatures.map((s, i) => {
          const { thisParameter } = calls[i].compilerSignature as ts.Signature & { thisParameter?: ts.Symbol };
          return thisParameter && !checker.isTypeAssignableTo(checker.getVoidType(),
            checker.getTypeOfSymbolAtLocation(thisParameter, node.compilerNode)) ? { ...s, needsReceiver: true as const } : s;
        });
        return { ...symbol, signatures, ...flags };
      }
      // An instantiated member has no declaration of its own to read the written type from.
      const written = p.getDeclarations().find(Node.isSetAccessorDeclaration)?.getParameters()[0]?.getType().compilerType;
      return { kind: 'variable', name, type: serializeType(propType, node, declaration?.getTypeNode?.()), ...flags,
        ...(written && !isInstantiated(p) && !checker.isTypeAssignableTo(propType.compilerType, written) ? { narrowWrite: true as const } : {}) };
    });
  });
}

// Walks the export path of `name` link by link and answers false at the first
// type-only one (`export type { C }`, `import type { C }` re-exported). A name the
// container's own export table does not hold came in through `export *`, so the
// walk continues in the modules it re-exports. `export type *` leaves no link to
// see, so a program holding one is not traced at all.
function exportedAsValue(container: SourceFile | ModuleDeclaration, name: string, depth = 0): boolean | undefined {
  if (depth > 16 || hasTypeOnlyStarExport(container.getProject())) return undefined;
  let symbol = container.getSymbol()?.getExport(name);
  // `export = C` is a value even though the export table has no `default`.
  if (!symbol && name === 'default' && Node.isSourceFile(container) &&
      container.getExportAssignments().some((a) => a.isExportEquals())) return true;
  if (!symbol && Node.isSourceFile(container)) {
    const reachable = container.getExportDeclarations()
      .filter(d => !d.hasNamedExports() && !d.getNamespaceExport())
      .map(d => d.getModuleSpecifierSourceFile())
      .filter((target): target is SourceFile => !!target);
    return reachable.some(target => exportedAsValue(target, name, depth + 1)) || undefined;
  }
  for (let hops = 0; symbol && hops < 64; hops++) {
    if (symbol.getDeclarations().some(d => ts.isTypeOnlyImportOrExportDeclaration(d.compilerNode))) return false;
    if (!symbol.isAlias()) return true;
    symbol = symbol.getImmediatelyAliasedSymbol();
  }
  return undefined;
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

// Literal inference depends on the resolved bound, including aliases,
// template literals and keyof expressions that look opaque in source.
function primitiveConstraint(type?: Type): Partial<ApiTypeParameter> {
  const t = type?.compilerType;
  const flags = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike |
    ts.TypeFlags.BigIntLike | ts.TypeFlags.ESSymbolLike | ts.TypeFlags.Index;
  const containsPrimitive = (part: ts.Type): boolean =>
    part.isUnionOrIntersection() ? part.types.some(containsPrimitive) : !!(part.flags & flags);
  return t && containsPrimitive(t) ? { primitiveConstraint: true } : {};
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
      ...primitiveConstraint(c?.getType()),
      constraint: c ? { text: normalizeTypeText(c.getText()) } : undefined,
      hasDefault: d != null,
      default: d ? { text: normalizeTypeText(d.getText()) } : undefined,
    };
  });
}

function restMetadata(type: Type, rest: boolean): Partial<Pick<ApiParameter, 'restMinLength' | 'isOptional'>> {
  if (!rest) return {};
  const variants = type.isUnion() ? type.getUnionTypes() : [type];
  const minimum = Math.min(...variants.map((t) =>
    t.isTuple() ? (t.compilerType.target as ts.TupleType).minLength : 0,
  ));
  return minimum > 0 ? { restMinLength: minimum, isOptional: false } : {};
}

function predicateMetadata(node: Node, signature?: ts.Signature): Pick<ApiFunctionSignature, 'predicate'> {
  const checker = node.getProject().getTypeChecker().compilerObject;
  const sig = signature ?? checker.getSignatureFromDeclaration(node.compilerNode as ts.SignatureDeclaration);
  const p = sig && checker.getTypePredicateOfSignature(sig);
  if (!p) return {};
  // Named classes may be opaque outside this checker. Retain evidence that
  // a new union member cannot be assigned to any of the retained members.
  const members = p.type?.isUnion() ? p.type.types : [];
  const union = members.length && members.length <= 32 ? members.map(type => ({
    text: normalizeTypeText(checker.typeToString(type, node.compilerNode, ts.TypeFormatFlags.NoTruncation)),
    independent: members.every(other => other === type || !checker.isTypeAssignableTo(type, other)),
  })) : undefined;
  return { predicate: {
    ...(union && { union }),
    subject: p.parameterIndex ?? 'this',
    asserts: p.kind === ts.TypePredicateKind.AssertsIdentifier || p.kind === ts.TypePredicateKind.AssertsThis,
    target: p.type ? normalizeTypeText(checker.typeToString(p.type, node.compilerNode)) : undefined,
  } };
}

// Build an ApiFunctionSignature from a call/construct signature declaration.
// These nodes expose the same parameter / return / type-parameter accessors as
// function declarations but are not covered by convertFunctionSignatures' node
// guards (and must not force the constructor's `void` return).
// Whether a call may leave this argument out, which is what TypeScript decides:
// Rest tuples override this default in restMetadata. A default can only be omitted when no required parameter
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
  const params: ApiParameter[] = (n.getParameters?.() ?? []).map((p: any) => withParameterReads(p.getType(), node, {
    name: p.getName(),
    type: serializeType(p.getType(), node, p.getTypeNode?.()),
    isOptional: paramIsOptional(p) ?? p.isOptional?.() ?? false,
    isRest: p.isRestParameter?.() ?? false,
    ...restMetadata(p.getType(), p.isRestParameter?.() ?? false),
  }, p));
  const returnNode = n.getReturnTypeNode?.();
  const returnType: SerializedType = n.getReturnType
    ? serializeType(n.getReturnType(), node, returnNode)
    : { text: 'unknown' };
  return { parameters: params, returnType, ...predicateMetadata(node), typeParameters: convertTypeParams(node) };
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
      return withParameterReads(paramType, contextNode, {
        name: p.getName(),
        type: serializeType(paramType, contextNode, (valueDecl as { getTypeNode?: () => Node | undefined } | undefined)?.getTypeNode?.()),
        // The symbol's Optional flag is set for a `?` property, never for a
        // parameter, so `(a?: string) => void` read as required. The declaration
        // says what a call may leave out.
        isOptional: paramIsOptional(valueDecl as ParamLike | undefined) ?? p.isOptional(),
        isRest,
        ...restMetadata(paramType, isRest),
      }, valueDecl);
    }),
    ...predicateMetadata(contextNode, sig.compilerSignature),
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
        ...primitiveConstraint(constraintType),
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
  const params: ApiParameter[] = node.getParameters().map((p) => withParameterReads(p.getType(), node, {
    name: p.getName(),
    type: serializeType(p.getType(), node, p.getTypeNode()),
    isOptional: paramIsOptional(p) ?? p.isOptional(),
    isRest: p.isRestParameter(),
    ...restMetadata(p.getType(), p.isRestParameter()),
  }, p));

  const rawReturnType = (node as any).getReturnType?.();
  const returnTypeNode = (node as { getReturnTypeNode?: () => Node | undefined }).getReturnTypeNode?.();
  const returnType: SerializedType = Node.isConstructorDeclaration(node)
    ? { text: 'void' }
    : rawReturnType ? serializeType(rawReturnType, node, returnTypeNode) : { text: 'unknown' };

  return [{
    parameters: params,
    ...predicateMetadata(node),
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
    inheritedMembers: inheritedPublicMembers(node),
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
  const union = node.getType().compilerType;
  if (!result.typeParameters.length && union.isUnion() && typeNode && Node.isUnionTypeNode(typeNode)) {
    // A class may be opaque in the standalone variance probe. Ask the
    // original checker whether each primitive is already covered.
    const checker = node.getProject().getTypeChecker().compilerObject;
    const primitives = [checker.getStringType(), checker.getNumberType(), checker.getBooleanType(),
      checker.getBigIntType(), checker.getESSymbolType()];
    result.unionPrimitives = primitives.filter(t => checker.isTypeAssignableTo(t, union))
      .map(t => checker.typeToString(t));
  }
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

// Names a subclass must implement and names only a subclass can use, inherited ones
// included. Unknown when a base did not resolve, because its members are missing.
function subclassContract(node: ClassDeclaration): Pick<ApiClassSymbol, 'abstractMembers' | 'protectedMembers' | 'protectedStaticMembers'> {
  const base = node.getExtends()?.getType();
  if (base?.isAny() || base?.isUnknown()) return {};
  const named = (type: Type | undefined, flag: ts.ModifierFlags) => (type?.getProperties() ?? [])
    .filter((p) => !isHidden(p) &&
      p.getDeclarations().some((d) => ts.getCombinedModifierFlags(d.compilerNode as ts.Declaration) & flag))
    .map((p) => p.getName()).sort();
  return {
    abstractMembers: named(node.getType(), ts.ModifierFlags.Abstract),
    protectedMembers: named(node.getType(), ts.ModifierFlags.Protected),
    protectedStaticMembers: named(node.getSymbol()?.getTypeAtLocation(node), ts.ModifierFlags.Protected),
  };
}

// Include library bases such as Date, which need not be exported by the package.
function inheritedPublicMembers(node: ClassDeclaration | InterfaceDeclaration): string[] | undefined {
  const bases = node.getBaseTypes();
  if (!bases.length || bases.some((base) => base.isAny() || base.isUnknown())) return undefined;
  const names = new Set<string>();
  for (const base of bases) {
    for (const member of base.getProperties()) {
      const name = member.getName();
      // Symbol IDs are local to a compiler run and cannot be compared as names.
      if (name.startsWith('__@') || name.startsWith('#')) continue;
      const visible = member.getDeclarations().some((decl) => {
        const flags = ts.getCombinedModifierFlags(decl.compilerNode as ts.Declaration);
        return !(flags & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected | ts.ModifierFlags.Static)) &&
          !decl.getFirstChildByKind(SyntaxKind.PrivateIdentifier);
      });
      if (visible) names.add(name);
    }
  }
  return [...names].sort();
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
  const classMethodMap = new Map<string, ApiClassSymbol['methods'][number]>();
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
        isOptional: m.hasQuestionToken(),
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
    ...(extendsClause && !extendsClause.getTypeArguments().length && Node.isIdentifier(extendsClause.getExpression())
      ? { implicitBase: extendsClause.getExpression().getText() } : {}),
    inheritedMembers: inheritedPublicMembers(node),
    hasNonPublicMembers,
    hasIndexSignature,
    isAbstract: node.isAbstract(),
    ...subclassContract(node),
  };
}

function convertVariable(name: string, node: Node): ApiVariableSymbol {
  const typeNode = (node as { getTypeNode?: () => Node | undefined }).getTypeNode?.();
  return {
    kind: 'variable',
    name,
    // EDGE-4: use node as context for getText()
    type: serializeType(node.getType(), node, typeNode),
    ...(typeNode && typeNode.getKind() !== SyntaxKind.AnyKeyword && node.getType().isAny() ? { openEnded: true as const } : {}),
  };
}
