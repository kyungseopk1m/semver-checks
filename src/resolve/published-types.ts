import fs from 'node:fs';
import path from 'node:path';
import { ts } from 'ts-morph';
import { cleanupTmpDir } from './git-resolver.js';
import { resolveNpmSpec, SAFE_SPEC_RE } from './npm-resolver.js';

// Resolve as an external ESM consumer. A package's own "types" field can
// still point to a real file that its exports map hides from NodeNext.
export function publishedEntry(root: string, subpath = ''): string | undefined {
  const prefix = '/node_modules/subject/';
  const local = (file: string) => {
    if (!file.startsWith(prefix)) return;
    const actual = path.resolve(root, file.slice(prefix.length));
    if (actual.startsWith(path.resolve(root) + path.sep)) return actual;
  };
  const host: ts.ModuleResolutionHost = {
    fileExists(file) {
      const name = local(file);
      return !!name && ts.sys.fileExists(name);
    },
    readFile(file) {
      const name = local(file);
      return name ? ts.sys.readFile(name) : undefined;
    },
  };
  const result = ts.resolveModuleName('subject' + subpath, '/consumer.mts', {
    moduleResolution: ts.ModuleResolutionKind.NodeNext, module: ts.ModuleKind.NodeNext,
    types: [],
  }, host, undefined, undefined, ts.ModuleKind.ESNext).resolvedModule;
  return result && local(result.resolvedFileName);
}

const declaration = /\.d\.[cm]?ts$/;
export function lostPublishedTypes(oldRoot: string, newRoot: string): boolean {
  const next = publishedEntry(newRoot);
  return !!next && /\.[cm]?js$/.test(next) && declaration.test(publishedEntry(oldRoot) ?? '');
}

// Only follow explicit declaration re-exports from exact registry dependencies.
// Pack each in isolation. No install, range resolution or lifecycle scripts.
export function stageReexports(root: string): void {
  const seen = new Set<string>();
  let remaining = 12;
  function visit(dir: string, subpath: string, stack: Set<string>) {
    const manifestPath = path.join(dir, 'package.json');
    if (!fs.existsSync(manifestPath)) return;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!manifest.dependencies) return;
    const file = publishedEntry(dir, subpath);
    if (!file || !declaration.test(file) || seen.has(file)) return;
    seen.add(file);
    const source = fs.readFileSync(file, 'utf8');
    if (!source.includes('export')) return;
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
    for (const stmt of tree.statements) {
      if (!ts.isExportDeclaration(stmt) || !stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const specifier = stmt.moduleSpecifier.text;
      const name = specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
      if (!/^(?:@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*$/.test(name)) continue;
      const version = manifest.dependencies?.[name];
      if (typeof version !== 'string') continue;
      const spec = name + '@' + version;
      if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version) || !SAFE_SPEC_RE.test(spec) || stack.has(spec)) continue;
      const dest = path.join(dir, 'node_modules', name);
      if (!fs.existsSync(dest)) {
        if (remaining === 0) throw Error(`Cannot compare incomplete declarations: limit of 12 extra packages per side exceeded at ${spec}`);
        remaining--;
        const dep = resolveNpmSpec(spec);
        try {
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.renameSync(dep.projectPath, dest);
        } finally {
          cleanupTmpDir(dep.tmpDir);
        }
      }
      visit(dest, specifier.slice(name.length), new Set([...stack, spec]));
    }
  }
  visit(root, '', new Set());
}
