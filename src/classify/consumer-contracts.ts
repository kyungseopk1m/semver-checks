import { ts } from 'ts-morph';
import { UNPRINTABLE_SUFFIX } from '../extract/unprintable.js';

// Inspect only the outer contract when nested names prevent a full variance
// comparison. Do not draw conclusions from a partial or recovered parse.
function parse(text: string): ts.TypeNode | undefined {
  if (text.includes(UNPRINTABLE_SUFFIX)) return;
  const file = ts.createSourceFile('contract.ts', 'type T = ' + text, ts.ScriptTarget.Latest);
  const alias = file.statements[0];
  const diagnostics = (file as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics;
  if (diagnostics?.length || file.statements.length !== 1 || !ts.isTypeAliasDeclaration(alias)) return;
  return alias.type;
}

function members(node: ts.TypeNode): ts.TypeNode[] {
  if (ts.isParenthesizedTypeNode(node)) return members(node.type);
  if (ts.isUnionTypeNode(node)) return node.types.flatMap(members);
  return [node];
}

// A callable is incompatible with a consumer reading a primitive value,
// independently of any private names in the callable's signature.
export function gainsCallable(before: string, after: string): boolean {
  if (!after.includes('=>')) return false;
  const old = parse(before);
  const next = parse(after);
  return !!old && !!next && members(old).every(t =>
    t.kind === ts.SyntaxKind.NumberKeyword || t.kind === ts.SyntaxKind.StringKeyword ||
    t.kind === ts.SyntaxKind.BooleanKeyword || t.kind === ts.SyntaxKind.BigIntKeyword ||
    t.kind === ts.SyntaxKind.UndefinedKeyword || ts.isLiteralTypeNode(t)) &&
    members(next).some(ts.isFunctionTypeNode);
}

// Parameters<Callback> can now be shorter than the tuple the old consumer
// requires. A rest tuple can encode mandatory positions, so skip it.
function minimumArgs(text: string): number | undefined {
  let type = parse(text);
  while (type && ts.isParenthesizedTypeNode(type)) type = type.type;
  if (!type || !ts.isFunctionTypeNode(type) || type.typeParameters) return;
  let required = 0;
  for (const param of type.parameters) {
    if (param.dotDotDotToken || param.initializer || !param.type) return;
    if (ts.isIdentifier(param.name) && param.name.text === 'this') continue;
    if (!param.questionToken) required++;
  }
  return required;
}

export function shorterCallback(before: string, after: string): boolean {
  if (!before.includes('=>') || !after.includes('=>')) return false;
  const old = minimumArgs(before);
  const next = minimumArgs(after);
  return old !== undefined && next !== undefined && next < old;
}

// Restrict exhaustive-key inference to closed, readonly, self-named
// constants. Ordinary object extensions remain subject to variance grading.
function constantKeys(text: string): Set<string> | undefined {
  const type = parse(text);
  if (!type || !ts.isTypeLiteralNode(type) || !type.members.length) return;
  const keys = new Set<string>();
  for (const m of type.members) {
    if (!ts.isPropertySignature(m) || m.questionToken || !m.modifiers?.some(t => t.kind === ts.SyntaxKind.ReadonlyKeyword) ||
        !(ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)) || !m.type || !ts.isLiteralTypeNode(m.type) ||
        !ts.isStringLiteral(m.type.literal) || m.name.text !== m.type.literal.text || keys.has(m.name.text)) return;
    keys.add(m.name.text);
  }
  return keys;
}

export function gainsConstantKey(before: string, after: string): boolean {
  if (!before.includes('readonly') || !after.includes('readonly')) return false;
  const old = constantKeys(before);
  const next = constantKeys(after);
  return !!old && !!next && next.size > old.size && [...old].every(key => next.has(key));
}
