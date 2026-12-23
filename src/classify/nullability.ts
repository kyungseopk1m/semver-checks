import { ts } from 'ts-morph';

// A callback's nested 'any' prevents a full comparison but says nothing
// about whether the property itself can be null under strictNullChecks.
function nullable(node: ts.TypeNode): boolean | undefined {
  if (ts.isParenthesizedTypeNode(node)) return nullable(node.type);
  if (ts.isUnionTypeNode(node)) {
    const states = node.types.map(nullable);
    if (states.includes(true)) return true;
    return states.includes(undefined) ? undefined : false;
  }
  if (ts.isLiteralTypeNode(node)) return node.literal.kind === ts.SyntaxKind.NullKeyword;
  if (ts.isFunctionTypeNode(node) || ts.isConstructorTypeNode(node) ||
      ts.isTypeLiteralNode(node) || ts.isArrayTypeNode(node) || ts.isTupleTypeNode(node)) return false;
  switch (node.kind) {
    case ts.SyntaxKind.StringKeyword:
    case ts.SyntaxKind.NumberKeyword:
    case ts.SyntaxKind.BooleanKeyword:
    case ts.SyntaxKind.BigIntKeyword:
    case ts.SyntaxKind.SymbolKeyword:
    case ts.SyntaxKind.ObjectKeyword:
    case ts.SyntaxKind.NeverKeyword:
    case ts.SyntaxKind.VoidKeyword:
    case ts.SyntaxKind.UndefinedKeyword:
      return false;
    default: return undefined;
  }
}

function acceptsNull(text: string): boolean | undefined {
  const file = ts.createSourceFile('property.ts', 'type P = ' + text, ts.ScriptTarget.Latest);
  const alias = file.statements[0];
  return file.statements.length === 1 && ts.isTypeAliasDeclaration(alias) ? nullable(alias.type) : undefined;
}

export function addsNull(from: string, to: string): boolean {
  return /\bnull\b/.test(to) && acceptsNull(to) === true && acceptsNull(from) === false;
}
