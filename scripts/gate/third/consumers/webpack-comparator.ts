import { ModuleFilenameHelpers } from 'webpack';
const compare = (a: string, b: string): -1 | 0 | 1 => a < b ? -1 : a > b ? 1 : 0;
export const values = ModuleFilenameHelpers.replaceDuplicates(['a', 'a'], s => s + '2', compare);
