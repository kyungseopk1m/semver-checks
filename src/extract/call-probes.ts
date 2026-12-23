import path from 'node:path';
import { Node, type Project, type SourceFile } from 'ts-morph';
import type { ApiSnapshot, ApiFunctionSignature } from './api-snapshot.js';

// Ask the checker which overload wins for the same concrete consumer on
// both sides. Limit the search to one string argument and finite option
// discriminants. A missing sample gives no evidence in either direction.
export function probeCalls(
  project: Project, root: string, files: Record<string, SourceFile>, snapshot: ApiSnapshot,
): void {
  if (project.getCompilerOptions().noCheck) return;
  const lines: string[] = [];
  const samples: Array<{ signature: ApiFunctionSignature; key: string }> = [];
  for (const [key, file] of Object.entries(files)) {
    for (const [name, symbol] of Object.entries(snapshot.entrypoints[key])) {
      if (symbol.kind !== 'interface' && symbol.kind !== 'type-alias') continue;
      const calls = symbol.kind === 'interface' ? symbol.callSignatures : symbol.objectMembers?.callSignatures;
      if (!calls || calls.length < 2 || !/^[\w$]+$/.test(name)) continue;
      const first = calls[0];
      if (!first.parameters[0]?.type.text.split(' | ').includes('string') ||
          first.parameters.slice(1).some(p => !p.isOptional)) continue;
      const args = [''];
      if (symbol.typeParameters.length) {
        if (symbol.typeParameters.length !== 1 || !symbol.typeParameters[0].constraint) continue;
        const decl = file.getExportedDeclarations().get(name)?.[0];
        if (!decl || !(Node.isTypeAliasDeclaration(decl) || Node.isInterfaceDeclaration(decl))) continue;
        const bound = decl.getTypeParameters()[0]?.getConstraint()?.getType();
        if (!bound) continue;
        // Try each finite string option alone and with a boolean switch
        // referenced by the leading signature's conditional return.
        const flags = [...first.returnType.text.matchAll(/\[["']([\w$]+)["']\] extends true/g)]
          .map(m => m[1]).filter(key => bound.getProperty(key));
        if (!symbol.typeParameters[0].hasDefault) args.length = 0;
        for (const prop of bound.getProperties().slice(0, 128)) {
          if (args.length >= 32) break;
          const values = prop.getTypeAtLocation(decl).getUnionTypes().filter(t => t.isStringLiteral());
          if (values.length > 8) continue;
          for (const value of values) {
            for (const flag of ['', ...flags.slice(0, 2)]) {
              const option = { [prop.getName()]: value.getLiteralValue(), ...(flag && { [flag]: true }) };
              args.push(`<${JSON.stringify(option)}>`);
            }
          }
        }
      }
      const relative = path.relative(root, file.getFilePath()).split(path.sep).join('/');
      const spec = JSON.stringify('./' + relative.replace(/(?:\.d)?\.([cm]?)tsx?$/, '.$1js'));
      // Observe an exported generic result through conditional inference too.
      // A dependency missing from the extraction project may erase its
      // inherited methods while the type argument remains public.
      const wrapper = first.returnType.text.match(/(?:^|\? )([\w$]+)</)?.[1];
      const projections = wrapper && snapshot.entrypoints[key][wrapper] ? ['', wrapper] : [''];
      for (const arg of args.slice(0, 32)) {
        for (const projection of projections) {
          const i = lines.length;
          const result = projection
            ? `typeof r${i} extends import(${spec}).${projection}<infer V> ? V : never`
            : `typeof r${i}`;
          // One line per consumer lets diagnostics invalidate just that sample.
          lines.push(`declare const f${i}: import(${spec}).${name}${arg}; const r${i} = f${i}(""); export type R${i} = ${result};`);
          samples.push({ signature: first, key: `${arg}("")${projection ? ' via ' + projection : ''}` });
        }
      }
    }
  }
  if (!lines.length) return;
  const filename = path.join(root, '__semver_checks_calls__.ts');
  if (project.getSourceFile(filename) || project.getFileSystem().fileExistsSync(filename)) return;
  const probe = project.createSourceFile(filename, [...lines, 'export {};'].join('\n'));
  const program = project.getProgram().compilerObject;
  const source = probe.compilerNode;
  if (program.getSyntacticDiagnostics(source).length) return;
  const invalid = new Set<number>();
  for (const diagnostic of program.getSemanticDiagnostics(source)) {
    if (diagnostic.start === undefined || diagnostic.file !== source) return;
    invalid.add(source.getLineAndCharacterOfPosition(diagnostic.start).line);
  }
  probe.getTypeAliases().forEach((alias, i) => {
    if (invalid.has(i)) return;
    const result = alias.getType().getText();
    if (!['string', 'number', 'boolean', 'unknown', 'null', 'undefined'].includes(result)) return;
    const { signature, key } = samples[i];
    (signature.callResults ??= {})[key] = result;
  });
}
