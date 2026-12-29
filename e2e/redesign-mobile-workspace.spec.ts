import { expect, test } from '@playwright/test';
import { mockSession } from './audit-fixtures';

async function customers(page: import('@playwright/test').Page) {
  await mockSession(page, '/customers', false);
  await page.route('**/api/customers?**', route => route.fulfill({ json: Array.from({ length: 45 }, (_, index) => ({
    id: `mobile-${index}`, name: `Mobile Customer ${index}`, email: `customer-${index}@example.test`, phone: '9000000000',
  })) }));
  await page.goto('/customers');
  await expect(page.getByTestId('customer-mobile-0')).toBeVisible();
}

test('critical mobile shell stays fixed while the customer page header scrolls with content', async ({ page }) => {
  await customers(page);
  const phone = page.viewportSize()!.width < 768;
  const header = page.getByRole('heading', { name: 'Customers', exact: true });
  const initial = await header.boundingBox();
  const workspace = page.getByTestId('mobile-workspace-header');
  const workspaceInitial = phone ? await workspace.boundingBox() : null;
  const card = page.getByTestId('customer-mobile-0');
  const cardInitial = await card.boundingBox();
  const scroll = await card.evaluate(element => {
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      if (/(auto|scroll)/.test(getComputedStyle(parent).overflowY) && parent.scrollHeight > parent.clientHeight + 200) {
        parent.scrollTop = 500;
        return parent.scrollTop;
      }
    }
    return 0;
  });
  expect(scroll).toBeGreaterThan(200);
  if (phone) await expect.poll(async () => (await header.boundingBox())!.y).toBeLessThan(initial!.y - 40);
  else await expect.poll(async () => (await header.boundingBox())!.y).toBe(initial!.y);
  if (phone) expect((await workspace.boundingBox())!.y).toBe(workspaceInitial!.y);
  expect(await page.evaluate(() => document.scrollingElement!.scrollTop)).toBe(0);
  expect((await card.boundingBox())!.y).toBeLessThan(cardInitial!.y - 40);
});

test('critical navigation stays hidden throughout mobile search and returns on blur', async ({ page }) => {
  await customers(page);
  const phone = page.viewportSize()!.width < 768;
  const navigation = page.getByRole('navigation', { name: 'Primary', exact: true });
  const workspace = page.getByTestId('mobile-workspace-header');
  await expect(navigation).toBeVisible();
  const input = page.getByTestId('customers-search');
  await input.fill('Mobile Customer 2');
  await expect(page.getByTestId('customer-mobile-2')).toBeVisible();
  if (phone) {
    await expect(navigation).toBeHidden();
    await expect(workspace).toBeVisible();
    await input.press('Backspace');
    await expect(navigation).toBeHidden();
    const viewport = page.viewportSize()!;
    await page.setViewportSize({ width: viewport.height, height: viewport.width });
    await expect(input).toHaveValue('Mobile Customer ');
    await page.setViewportSize(viewport);
    await expect(navigation).toBeHidden();
  } else await expect(navigation).toBeVisible();
  await input.blur();
  await expect(navigation).toBeVisible();
  if (phone) await expect(workspace).toBeVisible();
});

test('critical mobile controls collapse together and preserve page state', async ({ page }) => {
  await customers(page);
  const navigation = page.getByRole('navigation', { name: 'Primary', exact: true });
  const toggle = page.getByTestId('workspace-controls-toggle');
  const floor = page.getByTestId('floor-switcher');
  const input = page.getByTestId('customers-search');
  await input.fill('Mobile Customer 2');
  await input.blur();
  await expect(navigation).toBeVisible();
  if (page.viewportSize()!.width >= 768) {
    const sidebar = page.getByTestId('admin-sidebar-collapse-toggle');
    await sidebar.click();
    await expect(sidebar).toHaveAttribute('aria-expanded', 'false');
    await expect(input).toHaveValue('Mobile Customer 2');
    await sidebar.click();
    await expect(sidebar).toHaveAttribute('aria-expanded', 'true');
    return;
  }
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(navigation).toBeHidden();
  await expect(floor).toBeHidden();
  await expect(input).toHaveValue('Mobile Customer 2');
  await expect(page.getByTestId('customer-mobile-2')).toBeVisible();
  await toggle.click();
  await expect(navigation).toBeVisible();
  await expect(floor).toBeVisible();
});

test('pasted customer names ignore surrounding spaces and search beyond the first batch', async ({ page }) => {
  await customers(page);
  const input = page.getByTestId('customers-search');
  await input.fill('  mobile customer 44  ');
  await expect(page.getByTestId('customer-mobile-44')).toBeVisible();
  await expect(page.getByTestId('customer-mobile-0')).toHaveCount(0);
  await input.fill('   ');
  await expect(page.getByTestId('customer-mobile-0')).toBeVisible();
  await expect(page.getByTestId('customers-show-more')).toBeVisible();
});

test('workspace identifies the current destination and keeps links within the sheet', async ({ page }) => {
  await customers(page);
  if (page.viewportSize()!.width >= 768) {
    await expect(page.getByTestId('nav-customers')).toHaveAttribute('aria-current', 'page');
    return;
  }
  await page.getByTestId('bottom-nav-more').click();
  const sheet = page.getByRole('dialog', { name: 'Workspace' });
  await expect(sheet.getByRole('link', { name: 'Customers', exact: true })).toHaveAttribute('aria-current', 'page');
  const links = sheet.getByRole('link');
  expect(await links.count()).toBeGreaterThan(1);
  expect(await links.evaluateAll(nodes => nodes.every(node => {
    const box = node.getBoundingClientRect();
    return box.height >= 44 && box.left >= 0 && box.right <= innerWidth && node.scrollWidth <= node.clientWidth + 1;
  }))).toBe(true);
});
