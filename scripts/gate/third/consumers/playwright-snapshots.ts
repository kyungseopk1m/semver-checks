import type { FullConfig } from '@playwright/test';
export function policy(config: FullConfig): 'all' | 'changed' | 'missing' | 'none' {
  return config.updateSnapshots;
}
