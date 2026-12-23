import type { Node } from '@babel/types';
type Visitors = Record<Node['type'], () => void>;
declare const existing: Omit<Visitors, 'StructDeclaration'>;
export const visitors: Visitors = existing;
