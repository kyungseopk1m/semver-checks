import type { Program, Identifier, Node } from 'estree';
export const root: Program = { type: 'Program', sourceType: 'module', body: [] };
export function isName(node: Node): node is Identifier { return node.type === 'Identifier'; }
