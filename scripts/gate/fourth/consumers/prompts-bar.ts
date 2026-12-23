import { symbolBar } from '@clack/prompts';
export const bar = (s: Parameters<typeof symbolBar>[0]): string => symbolBar(s);
