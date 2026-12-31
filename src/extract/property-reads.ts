import { ts, type Project, type SourceFile } from 'ts-morph';
import { pathSegment, type ApiSnapshot, type ApiInterfaceSymbol, type ApiVariableSymbol } from './api-snapshot.js';

export function isReadonlySymbol(symbol: ts.Symbol): boolean {
  const { flags, links, declarations = [] } = symbol as ts.Symbol & { links?: { checkFlags?: number } };
  // A mapped type such as `Readonly<T>` records its own modifier here, and nowhere public.
  const [mappedReadonly, mapped] = [1 << 3, 1 << 18].map((flag) => !!((links?.checkFlags ?? 0) & flag));
  return mappedReadonly || !!(flags & ts.SymbolFlags.GetAccessor && !(flags & ts.SymbolFlags.SetAccessor)) ||
    !mapped && declarations.length > 0 &&
      declarations.every((d) => !!(ts.getCombinedModifierFlags(d) & ts.ModifierFlags.Readonly));
}

// Resolve these after serialization so extra checker queries cannot reorder
// printed unions. Inspect the instantiated property, including private bases.
export function probePropertyReads(project: Project, files: Record<string, SourceFile>, snapshot: ApiSnapshot) {
  const checker = project.getTypeChecker().compilerObject;
  for (const [key, file] of Object.entries(files)) {
    const declarations = new Map([...file.getExportedDeclarations()].map(([name, nodes]) => [pathSegment(name), nodes]));
    for (const [name, symbol] of Object.entries(snapshot.entrypoints[key])) {
      if (symbol.kind !== 'interface' && symbol.kind !== 'variable') continue;
      const node = declarations.get(name.replace(/^typeof /, ''))?.map(d => d.compilerNode)
        .find(symbol.kind === 'interface' ? ts.isInterfaceDeclaration : ts.isVariableDeclaration);
      if (!node) continue;
      if (symbol.kind === 'interface' && ts.isInterfaceDeclaration(node)) {
        readFields(checker, node, symbol);
      }
      if (symbol.kind === 'variable' && ts.isVariableDeclaration(node) && node.type && ts.isTypeLiteralNode(node.type)) {
        readObject(checker, node.type, symbol);
      }
    }
  }
}

function readFields(checker: ts.TypeChecker, node: ts.InterfaceDeclaration, symbol: ApiInterfaceSymbol) {
  const props = checker.getPropertiesOfType(checker.getTypeAtLocation(node));
  if (props.length > 512) return;
  const reads: NonNullable<ApiInterfaceSymbol['primitiveReads']> = [];
  for (const prop of props) {
    if (!prop.valueDeclaration || !ts.isPropertySignature(prop.valueDeclaration)) continue;
    const type = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(prop, node));
    const parts = type.isUnion() ? type.types : [type];
    if (parts.length > 32) continue;
    const primitive = parts.every(t => t.flags & ts.TypeFlags.NumberLike) ? 'number'
      : parts.every(t => t.flags & ts.TypeFlags.StringLike) ? 'string'
      : parts.every(t => t.flags & ts.TypeFlags.BooleanLike) ? 'boolean' : undefined;
    const extra = parts.find(t => (t.flags & ts.TypeFlags.Object) && (checker.isArrayType(t) || t.getCallSignatures().length > 0));
    if (primitive || extra) reads.push({
      name: prop.name, primitive, extra: extra && (checker.isArrayType(extra) ? 'array' : 'function'),
    });
  }
  if (reads.length) symbol.primitiveReads = reads;
}

// A call like tools.fmt.tick(1) uses tools.fmt as its receiver. Check the
// actual object against an explicit this parameter instead of comparing names.
function readObject(checker: ts.TypeChecker, node: ts.TypeLiteralNode, symbol: ApiVariableSymbol) {
  const reads: NonNullable<ApiVariableSymbol['objectReads']> = [];
  function visit(parent: ts.TypeLiteralNode, prefix: string) {
    if (parent.members.length > 128 || parent.members.some(ts.isIndexSignatureDeclaration)) return;
    for (const member of parent.members) {
      if (!member.name || !ts.isIdentifier(member.name)) continue;
      const key = prefix + member.name.text;
      if (ts.isPropertySignature(member) && member.type) {
        if (ts.isTypeLiteralNode(member.type) && !prefix) visit(member.type, key + '.');
        if (!prefix && member.questionToken) reads.push({ key, state: 'optional' });
        if (!ts.isFunctionTypeNode(member.type)) continue;
      } else if (!ts.isMethodSignature(member)) continue;
      const method = checker.getTypeAtLocation(member);
      const signatures = method.getCallSignatures();
      if (signatures.length !== 1) continue;
      const receiver = signatures[0].thisParameter;
      if (!receiver) reads.push({ key, state: 'free' });
      else {
        const target = checker.getTypeOfSymbolAtLocation(receiver, member);
        if (target.flags & ts.TypeFlags.Object && !checker.isTypeAssignableTo(checker.getTypeAtLocation(parent), target)) {
          reads.push({ key, state: 'incompatible' });
        }
      }
    }
  }
  visit(node, '');
  if (!node.members.some(ts.isIndexSignatureDeclaration) && node.members.length <= 128) {
    symbol.objectKeys = checker.getPropertiesOfType(checker.getTypeAtLocation(node)).map(p => p.name);
  }
  if (reads.length) symbol.objectReads = reads;
}
