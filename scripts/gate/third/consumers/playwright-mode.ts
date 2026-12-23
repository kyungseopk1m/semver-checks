import type { TestRun } from '@playwright/test/reporter';
declare const mock: Omit<TestRun, 'mode'>;
export const run: TestRun = mock;
