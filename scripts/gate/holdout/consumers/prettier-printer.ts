import type { Printer } from 'prettier';
type Callback = Parameters<Printer<object>['print']>[2];
declare const printPath: (path: import('prettier').AstPath<object>) => import('prettier').Doc;
const callback: Callback = printPath;
