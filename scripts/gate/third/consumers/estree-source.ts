import type { Program } from 'estree';
export const mode = (p: Program): 'script' | 'module' => p.sourceType;
