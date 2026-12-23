import load from 'unplugin/rspack/loaders/load';
type Source = Parameters<typeof load>[0];
export const text = (input: Source): string => input;
