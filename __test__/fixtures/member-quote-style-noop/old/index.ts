export interface Headers {
  'content-type': string;
  x: number;
  'retry'?: boolean;
  1: string;
  'go'(): void;
  get 'size'(): number;
}
export type Options = { 'max-age': number; mode: 'a' | 'b' };
export declare class Client {
  'base-url': string;
  timeout: number;
  'send'(): void;
  static 'create'(): Client;
}
export declare enum Level {
  'very-low' = 0,
  high = 1,
}
