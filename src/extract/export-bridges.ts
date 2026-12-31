import path from 'node:path';
import { Node, ts, type SourceFile } from 'ts-morph';

// Resolve only simple assignments to local declarations. A declaration file
// containing module.exports = X is invalid TypeScript, but the local class
// still identifies the shape behind a type-only ESM forwarding declaration.
function assignedSymbol(file: SourceFile, allowCommonJS: boolean) {
  const assignment = file.getExportAssignments().find(a => a.isExportEquals());
  const value = assignment?.getExpression();
  if (value && Node.isIdentifier(value)) return value.getSymbol();
  if (!allowCommonJS || !file.isDeclarationFile()) return;
  for (const statement of file.getStatements()) {
    if (!Node.isExpressionStatement(statement)) continue;
    const expr = statement.getExpression();
    if (!Node.isBinaryExpression(expr) || expr.getOperatorToken().getKind() !== ts.SyntaxKind.EqualsToken ||
        expr.getLeft().getText() !== 'module.exports') continue;
    const rhs = expr.getRight();
    if (Node.isIdentifier(rhs)) return rhs.getSymbol();
  }
}

function forwardedType(file: SourceFile, name: string): Node[] {
  const link = file.getSymbol()?.getExport(name);
  const clause = link?.isAlias() && link.getImmediatelyAliasedSymbol()?.getDeclarations()[0];
  if (!clause || !Node.isImportClause(clause) || !clause.isTypeOnly()) return [];
  const decl = clause.getParent();
  if (!Node.isImportDeclaration(decl)) return [];
  const spec = decl.getModuleSpecifierValue();
  if (!spec.startsWith('.') || !/\.d\.[cm]?ts$/.test(spec)) return [];
  const target = file.getProject().getSourceFile(path.resolve(file.getDirectoryPath(), spec));
  if (!target) return [];
  return assignedSymbol(target, true)?.getDeclarations() ?? [];
}

export function bridgeExports(file: SourceFile, exports: Map<string, Node[]>): void {
  if (!exports.has('default')) {
    // Namespace members merged into an assigned function or class are already
    // listed as named exports; the function or class itself is not.
    const assigned = assignedSymbol(file, false)?.getDeclarations() ?? [];
    const own = exports.size ? assigned.filter(d => !Node.isModuleDeclaration(d)) : assigned;
    if (own.length) exports.set('default', own);
  }
  for (const [name, nodes] of exports) {
    if (!nodes.length) {
      const target = forwardedType(file, name);
      if (target.some(Node.isClassDeclaration)) exports.set(name, target);
      continue;
    }
    // A facade may spell the same constructor as a const of type typeof C.
    // Resolve the constructor and its merged namespace, never a C instance.
    if (nodes.length !== 1 || !Node.isVariableDeclaration(nodes[0])) continue;
    if (!file.isDeclarationFile()) continue;
    const variable = nodes[0];
    const annotation = variable.getTypeNode();
    if (!annotation || !Node.isTypeQuery(annotation)) continue;
    const target = variable.getType().getSymbol()?.getDeclarations();
    if (target?.some(Node.isClassDeclaration)) exports.set(name, target);
  }
}
