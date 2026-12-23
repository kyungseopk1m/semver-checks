export declare function guard(x: unknown): x is string;
export declare function assert(x: unknown): asserts x is string;
export declare function tuple(): void;
export declare function optional(): void;
export declare function more(...args: [string]): void;
export declare function renamed(x: unknown): x is string;
export declare const arrow: (x: unknown) => x is string;
export declare class Structural { x: string }
export declare class Static { x: string }
export declare class AlreadyPrivate { private x: string }
export declare function truthy(value: unknown): asserts value;
export declare function flexible(): void;
export declare function variadic(): void;
