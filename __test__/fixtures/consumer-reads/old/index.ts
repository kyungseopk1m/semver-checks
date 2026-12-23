type Source = { path: string; hidden: string; maybe: number | undefined };
export declare function read(input: Omit<Source, 'hidden'>): void;
export declare function omitted(input: Pick<Source, 'maybe'>): void;
type Child = string | number;
export declare function render(...children: Child[]): void;
export declare function safe(...children: (string | null)[]): void;
type Items<T> = [T, ...T[]];
export declare function collect<T>(items: Items<T>): void;
export declare function writable(items: readonly [string]): void;
export interface Box<T> { value: T }
type Config = { format?: 'raw' | 'object'; unwrap?: boolean };
export type Client<C extends Config> = {
  (url: string, options?: object): C['unwrap'] extends true ? Box<string> : Box<Box<string>>;
  (url: number): number;
};
export interface Same {
  (key: string, options?: object): string;
  (key: number): number;
}
export interface Reordered {
  (key: string): string;
  (key: string, detail?: boolean): unknown;
}
export declare const build: { readonly major: 1; readonly minor: 2; readonly patch: number };
export interface Info { build: typeof build }
export declare const tagged: { readonly major: 1; readonly minor: 2; readonly patch: number; kind: 'a' };
export declare const incomplete: { readonly major: 1; readonly minor: 2 };
export declare const mutable: { major: 1; minor: 2; patch: 0 };
