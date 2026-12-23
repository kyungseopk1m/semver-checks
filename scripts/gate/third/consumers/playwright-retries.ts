import type { PlaywrightTestConfig } from '@playwright/test';
export const attempts = (cfg: PlaywrightTestConfig): number => cfg.retries ?? 0;
