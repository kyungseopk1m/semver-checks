import { identifier, callExpression, isIdentifier, type Node } from '@babel/types';
export const call = callExpression(identifier('run'), []);
export function label(node: Node): string { return isIdentifier(node) ? node.name : node.type; }
