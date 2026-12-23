import { format, check, type Options } from 'prettier';
const options: Options = { parser: 'babel', semi: false };
export const pretty = (s: string): Promise<string> => format(s, options);
export const valid = (s: string): Promise<boolean> => check(s, options);
