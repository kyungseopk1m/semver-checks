type Source = { path?: string; hidden?: string; maybe?: number };
export declare function read(input: Omit<Source, 'hidden'>): void;
export declare function omitted(input: Pick<Source, 'maybe'>): void;
type Child = string | number | null | undefined;
export declare function render(...children: Child[]): void;
export declare function safe(...children: string[]): void;
type Items<T> = readonly [T, ...T[]];
export declare function collect<T>(items: Items<T>): void;
export declare function writable(items: [string]): void;
export interface Box<T> { value: T }
type Config = { format?: 'raw' | 'object'; unwrap?: boolean };
export type Client<C extends Config> = {
  (url: string): C['unwrap'] extends true ? Box<C['format'] extends 'object' ? unknown : string> : Box<Box<string>>;
  (url: string, options?: object): C['unwrap'] extends true ? Box<string> : Box<Box<string>>;
  (url: number): number;
};
export interface Same {
  (key: string): string;
  (key: string, options?: object): string;
  (key: number): number;
}
export interface Reordered {
  (key: string, detail?: boolean): unknown;
  (key: string): string;
}
export declare const build: { readonly major: 1; readonly minor: 3; readonly patch: number };
export interface Info { build: typeof build }
export declare const tagged: { readonly major: 1; readonly minor: 3; readonly patch: number; kind: 'a' };
export declare const incomplete: { readonly major: 1; readonly minor: 3 };
export declare const mutable: { major: 1; minor: 3; patch: 0 };
