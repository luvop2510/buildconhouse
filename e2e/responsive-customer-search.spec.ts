import { expect, test } from '@playwright/test';
import { mockSession } from './audit-fixtures';
import { mockTodayOverview, todayFixture } from './today-fixtures';

test('clearing and repeating a failed customer search shows the fresh result', async ({ page }) => {
  await mockSession(page, '/dashboard', false);
  await mockTodayOverview(page);
  await page.route('**/api/dashboard/today', route => route.fulfill({ json: todayFixture() }));
  let fail = true;
  await page.route('**/api/customer-search?**', route => fail
    ? route.fulfill({ status: 503, json: { detail: 'Try later' } })
    : route.fulfill({ json: {
      rows: [{ kind: 'customer', id: 'sample', floor_id: 'first-floor', name: 'Sample customer' }],
      total: 1, page: 1, limit: 20,
    } }));

  await page.goto('/dashboard');
  const lookup = page.getByTestId('home-customer-search');
  const input = lookup.getByRole('textbox');
  await input.fill('sample');
  await expect(lookup).toContainText('Customer search unavailable');
  fail = false;
  await lookup.getByRole('button', { name: 'Clear search' }).click();
  await expect(input).toHaveValue('');
  await input.fill('sample');
  await expect(lookup.getByTestId('home-customer-result-customer-sample')).toBeVisible();
  await expect(lookup).not.toContainText('Customer search unavailable');
});
