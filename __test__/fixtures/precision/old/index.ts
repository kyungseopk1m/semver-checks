export class A { a = 1 }
export class B { b = 1 }
export class C { c = 1 }
export class Child extends A { d = 1 }
export declare function guard(x: unknown): x is A | B;
export declare function redundant(x: unknown): x is A | B;
export declare function narrow(x: unknown): x is string | number;
export declare function assertValue(x: unknown): asserts x is string | number;
export declare function subject(x: unknown, y: unknown): x is string;
export declare function relax<T extends string>(x: T): T;
export declare function tighten<T extends string | number>(x: T): T;
export declare function same<T extends number | string>(x: T): T;
type Pattern<T> = T extends string ? string : number;
export declare function match<T>(x: T): boolean;
export declare function match<T, P extends Pattern<NoInfer<T>>>(p: P, x: T): boolean;
export declare function reverse<T, P extends Pattern<T> & object>(p: P, x: T): boolean;
export interface Options {
  callback?: () => void;
  nested: (...args: any[]) => void;
  opaque: unknown;
  dynamic: any;
  writable: ((x: any) => void) | null;
  readonly readable: ((x: any) => void) | null;
}
export declare class Hooks { callback?: () => void }
export declare function numeric<T, P extends T & number>(p: P): T;
export declare function overloaded<T, P extends T>(p: P): T;
export declare function overloaded<T, P extends T>(p: P, x: T): T;
