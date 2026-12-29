import { expect, test } from '@playwright/test';
import { mockSession } from './audit-fixtures';
import { todayFixture } from './today-fixtures';

test('the first Today task fits above the fold and opens from its trailing arrow', async ({ page }) => {
  if (page.viewportSize()?.width === 320) await page.setViewportSize({ width: 320, height: 568 });
  await mockSession(page, '/dashboard', false);
  const data = todayFixture('first-floor', false);
  data.resources = ['quotations'];
  data.tasks = data.tasks.map(task => ({ ...task, resource: 'quotations', status: 'sent' }));
  await page.route('**/api/dashboard/today', route => route.fulfill({ json: data }));
  await page.goto('/dashboard');

  const task = page.getByTestId('today-task-quotations-followup-0');
  await expect(task).toBeInViewport({ ratio: 1 });
  const row = task.locator('..');
  const box = await row.boundingBox();
  if (!box) throw new Error('Missing first task');
  await row.click({ position: { x: box.width - 12, y: box.height / 2 } });
  await expect(page).toHaveURL(/\/quotations\/followup-0$/);
});
