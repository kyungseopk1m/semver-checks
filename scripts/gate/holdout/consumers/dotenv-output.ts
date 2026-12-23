import type { DotenvPopulateOutput } from 'dotenv';
export const port = (changes: DotenvPopulateOutput): string => changes.PORT;
