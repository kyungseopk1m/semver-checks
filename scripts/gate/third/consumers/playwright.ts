import { test, expect, defineConfig } from '@playwright/test';
export default defineConfig({ retries: 1, use: { trace: 'on-first-retry' } });
test('title', async ({ page }) => { await expect(page.getByRole('heading')).toBeVisible(); });
