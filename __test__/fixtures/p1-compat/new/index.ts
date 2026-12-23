export declare function guard(x: unknown): boolean;
export declare function assert(x: unknown): void;
export declare function tuple(...args: [id: string]): void;
export declare function optional(...args: [id?: string]): void;
export declare function more(...args: [string, number]): void;
export declare function renamed(value: unknown): value is string;
export declare const arrow: (x: unknown) => boolean;
export declare class Structural { x: string; private y: string }
export declare class Static { x: string; private static y: string }
export declare class AlreadyPrivate { private x: string; private y: number }
export declare function truthy(value: unknown): void;
export declare function flexible(...args: string[]): void;
export declare function variadic(...args: [string, ...number[]]): void;
