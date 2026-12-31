import { ts, type SourceFile } from 'ts-morph';
import type { ApiSnapshot } from './api-snapshot.js';

const packageName = (spec: string): string => spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/');

// An unresolved star contributes no symbols to the checker. Retain its
// package name so a previously installed dependency cannot look deleted.
// Local declarations are never downgraded solely because a star is missing.
export function recordReexports(snapshot: ApiSnapshot, key: string, file: SourceFile) {
  if (!file.compilerNode.statements.some(ts.isExportDeclaration)) return;
  const origins: Record<string, string[]> = Object.create(null);
  for (const [name, declarations] of file.getExportedDeclarations()) {
    const source = declarations[0]?.getSourceFile().getFilePath();
    if (!source || !declarations.every(d => d.getSourceFile().getFilePath() === source)) continue;
    // Staged packages are nested. Losing an intermediate re-export also
    // hides the names from its dependencies, including scoped packages.
    const chain = [...source.matchAll(/\/node_modules\/((?:@[^/]+\/)?[^/]+)/g)].map(m => m[1]);
    if (chain.length) origins[name] = chain;
  }
  const checker = file.getProject().getTypeChecker().compilerObject;
  const missing: Array<{ pkg: string; names?: string[] }> = [];
  const seen = new Set<ts.SourceFile>();
  const pending = [file.compilerNode];
  while (pending.length) {
    const current = pending.pop()!;
    if (seen.has(current)) continue;
    seen.add(current);
    // `import { x } from "pkg"; export { x }` re-exports as much as the one-line form.
    const imported = new Map<string, ts.StringLiteral>();
    for (const stmt of current.statements) {
      if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const { name, namedBindings } = stmt.importClause ?? {};
      const locals = !namedBindings ? [] : ts.isNamespaceImport(namedBindings) ? [namedBindings] : namedBindings.elements;
      for (const local of [name, ...locals.map((l) => l.name)]) if (local) imported.set(local.text, stmt.moduleSpecifier);
    }
    for (const stmt of current.statements) {
      if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const { name, propertyName } of stmt.exportClause.elements) {
          const from = imported.get((propertyName ?? name).text);
          if (!from) continue;
          const target = checker.getSymbolAtLocation(from);
          if (target) pending.push(...(target.declarations ?? []).filter(ts.isSourceFile));
          else if (!from.text.startsWith('.')) missing.push({ pkg: packageName(from.text), names: [name.text] });
        }
      }
      if (!ts.isExportDeclaration(stmt) || !stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const spec = stmt.moduleSpecifier.text;
      const target = checker.getSymbolAtLocation(stmt.moduleSpecifier);
      if (!target) {
        if (spec.startsWith('.')) continue;
        const pkg = packageName(spec);
        const clause = stmt.exportClause;
        if (!clause) missing.push({ pkg });
        else if (ts.isNamedExports(clause)) missing.push({ pkg, names: clause.elements.map(e => e.name.text) });
        else missing.push({ pkg, names: [clause.name.text] });
      } else {
        for (const declaration of target.declarations ?? []) {
          if (ts.isSourceFile(declaration)) pending.push(declaration);
        }
      }
    }
  }
  if (missing.length || Object.keys(origins).length) {
    (snapshot.reexports ??= {})[key] = { origins, missing };
  }
}
