import type { Page } from '@playwright/test';

// Playwright's Linux WebKit build substitutes underscores for spaces.
export function suggestedName(page: Page, filename: string) {
  return process.platform === 'linux' && page.context().browser()?.browserType().name() === 'webkit'
    ? filename.replace(/ /g, '_')
    : filename;
}
