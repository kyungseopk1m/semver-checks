import type { TSModuleDeclaration, TSModuleBlock } from '@babel/types';
export const body = (node: TSModuleDeclaration): TSModuleBlock => node.body;
