import { ts, type Type, type Node, type Project } from 'ts-morph';
import type { ApiParameter } from './api-snapshot.js';

// Parameters are also observable via Parameters<typeof fn> and contextual
// typing. Capture facts that can disappear behind an unchanged alias name.
// Resolving new types can change TypeScript's union print order. Defer
// these lookups until existing public declaration text has been captured.
const pending = new WeakMap<Project, Array<() => void>>();

export function finishCallbackReads(project: Project) {
  const tasks = pending.get(project);
  pending.delete(project);
  for (const resolve of tasks ?? []) resolve();
}

export function withParameterReads(type: Type, node: Node, param: ApiParameter, declaration = node): ApiParameter {
  Object.assign(param, parameterReads(type, declaration, param.isRest));
  const project = node.getProject();
  const options = project.getCompilerOptions();
  if (!param.isRest && (options.strictNullChecks ?? options.strict) &&
      type.compilerType.flags & (ts.TypeFlags.Object | ts.TypeFlags.Union)) {
    const tasks = pending.get(project) ?? [];
    tasks.push(() => {
      const checker = project.getTypeChecker().compilerObject;
      const reads = callbackFields(checker, checker.getNonNullableType(type.compilerType), node.compilerNode);
      if (reads.length) param.callbackReads = reads;
    });
    pending.set(project, tasks);
  }
  return param;
}

function parameterReads(type: Type, node: Node, rest: boolean): Partial<ApiParameter> {
  if (type.isTuple() && !rest) {
    return { readonlyTuple: (type.compilerType.target as ts.TupleType).readonly };
  }
  const options = node.getProject().getCompilerOptions();
  if (!(options.strictNullChecks ?? options.strict)) return {};
  const checker = node.getProject().getTypeChecker().compilerObject;
  if (rest) {
    const element = type.getArrayElementType()?.compilerType;
    if (!element || element.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter)) return {};
    return { restNulls: {
      null: checker.isTypeAssignableTo(checker.getNullType(), element),
      undefined: checker.isTypeAssignableTo(checker.getUndefinedType(), element),
    } };
  }

  if (ts.isParameter(node.compilerNode) && node.compilerNode.type &&
      stringOrBuffer(node.compilerNode.type, checker)) return { stringOrBuffer: true };

  // A mapped projection (Pick, Omit, etc.) can expose a private option
  // whose optional modifier changes without changing the printed projection.
  const t = type.compilerType;
  if (!(t.flags & ts.TypeFlags.Object) || !((t as ts.ObjectType).objectFlags & ts.ObjectFlags.Mapped)) return {};
  const props = checker.getPropertiesOfType(t);
  if (props.length > 128) return {};
  const optional: string[] = [];
  const defined: string[] = [];
  for (const p of props) {
    if (p.flags & ts.SymbolFlags.Optional) optional.push(p.name);
    else if (!checker.isTypeAssignableTo(checker.getUndefinedType(), checker.getTypeOfSymbolAtLocation(p, node.compilerNode))) {
      defined.push(p.name);
    }
  }
  return { projection: { optional, defined } };
}

// Published declarations may be inspected without @types/node. Verify the
// import binding even when TypeScript cannot resolve the external type.
function stringOrBuffer(type: ts.TypeNode, checker: ts.TypeChecker): boolean {
  if (!ts.isUnionTypeNode(type) || type.types.length !== 2 ||
      !type.types.some(t => t.kind === ts.SyntaxKind.StringKeyword)) return false;
  const ref = type.types.find(ts.isTypeReferenceNode);
  if (!ref || !ts.isIdentifier(ref.typeName) || ref.typeArguments) return false;
  const spec = checker.getSymbolAtLocation(ref.typeName)?.declarations?.[0];
  if (!spec || !ts.isImportSpecifier(spec) || (spec.propertyName ?? spec.name).text !== 'Buffer') return false;
  const source = spec.parent.parent.parent.moduleSpecifier;
  return ts.isStringLiteral(source) && (source.text === 'node:buffer' || source.text === 'buffer');
}

// A consumer reads the payload passed to its callback. Keep the search
// bounded to one options property and one required payload property.
function callbackFields(checker: ts.TypeChecker, options: ts.Type, node: ts.Node) {
  const result: NonNullable<ApiParameter['callbackReads']> = [];
  if (!(options.flags & ts.TypeFlags.Object)) return result;
  const props = checker.getPropertiesOfType(options);
  if (props.length > 128) return result;
  for (const prop of props) {
    if (!prop.valueDeclaration || !ts.isPropertySignature(prop.valueDeclaration)) continue;
    const type = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(prop, node));
    if (!(type.flags & ts.TypeFlags.Object)) continue;
    const calls = checker.getSignaturesOfType(type, ts.SignatureKind.Call);
    if (calls.length !== 1 || calls[0].typeParameters) continue;
    for (const [position, arg] of calls[0].parameters.entries()) {
      const payload = checker.getTypeOfSymbolAtLocation(arg, node);
      if (!(payload.flags & ts.TypeFlags.Object)) continue;
      const fields = checker.getPropertiesOfType(payload);
      if (fields.length > 128) continue;
      for (const field of fields) {
        if (field.flags & ts.SymbolFlags.Optional || !field.valueDeclaration ||
            !ts.isPropertySignature(field.valueDeclaration)) continue;
        const value = checker.getTypeOfSymbolAtLocation(field, node);
        const members = value.isUnion() ? value.types : [value];
        if (members.length > 32 || !members.every(t => t.isStringLiteral() && !(t.flags & ts.TypeFlags.EnumLiteral))) continue;
        const values = members.map(t => (t as ts.StringLiteralType).value).sort();
        result.push({ callback: prop.name, position, field: field.name, values });
      }
    }
  }
  return result;
}
