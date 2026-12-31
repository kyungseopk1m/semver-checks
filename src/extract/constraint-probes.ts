import path from 'node:path';
import type { Project, SourceFile } from 'ts-morph';
import type { ApiSnapshot, ApiTypeParameter } from './api-snapshot.js';

// A standalone variance probe cannot resolve dependent constraints that reference
// private aliases. Check explicit type arguments in the original project, once
// per snapshot. Only a transition from success to TS2344 proves a lost call.
export function probeConstraints(
  project: Project, root: string, files: Record<string, SourceFile>, snapshot: ApiSnapshot,
): void {
  if (project.getCompilerOptions().noCheck) return;
  const lines: string[] = [];
  const checks: Array<{ param: ApiTypeParameter; args: string }> = [];
  for (const [key, file] of Object.entries(files)) {
    const relative = path.relative(root, file.getFilePath()).split(path.sep).join('/');
    const spec = JSON.stringify('./' + relative.replace(/(?:\.d)?\.([cm]?)tsx?$/, '.$1js'));
    for (const [listed, symbol] of Object.entries(snapshot.entrypoints[key])) {
      const name = listed.replace(/^typeof /, '');
      if (symbol.kind !== 'function' || !/^[A-Za-z_$][\w$]*$/.test(name)) continue;
      const candidates = symbol.signatures.filter(({ typeParameters: t }) =>
        t.length >= 2 && t.slice(2).every(p => p.hasDefault));
      if (candidates.length !== 1) continue;
      const t = candidates[0].typeParameters;
      if (t.length !== 2 || t[0].constraint || !t[1].constraint) continue;
      for (const primitive of ['string', 'number', 'boolean']) {
        const args = `${primitive}, ${primitive}`;
        checks.push({ param: t[1], args });
        lines.push(`export type Probe${lines.length} = typeof import(${spec}).${name}<${args}>;`);
      }
    }
  }
  if (!lines.length) return;
  const filename = path.join(root, '__semver_checks_constraints__.ts');
  if (project.getSourceFile(filename) || project.getFileSystem().fileExistsSync(filename)) return;
  const probe = project.createSourceFile(filename, [...lines, 'export {};'].join('\n'));
  const errors = lines.map(() => [] as number[]);
  const program = project.getProgram().compilerObject;
  const source = probe.compilerNode;
  if (program.getSyntacticDiagnostics(source).length) return;
  for (const diagnostic of program.getSemanticDiagnostics(source)) {
    if (diagnostic.start === undefined || diagnostic.file !== source) return;
    const { line } = source.getLineAndCharacterOfPosition(diagnostic.start);
    if (!errors[line]) return;
    errors[line].push(diagnostic.code);
  }
  errors.forEach((codes, i) => {
    if (codes.some(code => code !== 2344)) return;
    const { param, args } = checks[i];
    (param.constraintChecks ??= {})[args] = codes.length === 0;
  });
}
