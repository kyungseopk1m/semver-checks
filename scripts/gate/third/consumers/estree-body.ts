import type { Program, Statement, ModuleDeclaration, Directive } from 'estree';
export const body = (p: Program): (Statement | ModuleDeclaration | Directive)[] => p.body;
