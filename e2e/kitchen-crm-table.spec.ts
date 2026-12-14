import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';

const headers = { 'X-Floor-Id': 'second-floor' };

test('Kitchen CRM tables combine filters, edit interest and restore the same lost project', async ({ page, context }, info) => {
  test.setTimeout(65000);
  await page.addInitScript(() => {
    localStorage.setItem('forge.jwt.kind', JSON.stringify('staff'));
    localStorage.setItem('forge.active-floor', JSON.stringify('second-floor'));
  });

  const marker = randomUUID().replaceAll('-', '');
  const localPhone = `9${BigInt(`0x${marker.slice(0, 12)}`).toString().slice(-9).padStart(9, '0')}`;
  const customerName = `Kitchen table fixture ${marker.slice(0, 8)}`;
  const siteName = `Fixture apartment ${marker.slice(0, 8)}`;
  const created = await context.request.post('/api/kitchen-projects', { headers, data: {
    idempotency_key: randomUUID(),
    customer: { name: customerName, phone: localPhone, address: siteName, city: 'Fixture City' },
    lead: { lead_date: '2024-12-08' },
  } });
  expect(created.ok(), await created.text()).toBe(true);
  const project = await created.json();
  const command = async (version: number, command: string, payload: Record<string, string>) => {
    const result = await context.request.post(`/api/kitchen-projects/${project.id}/commands`, { headers, data: {
      command, payload, expected_version: version, idempotency_key: randomUUID(),
    } });
    expect(result.ok(), await result.text()).toBe(true);
    return await result.json();
  };
  const read = async () => {
    const result = await context.request.get(`/api/kitchen-projects/${project.id}`, { headers });
    expect(result.ok(), await result.text()).toBe(true);
    return await result.json();
  };

  await page.goto(`/kitchen/stages/lead?search=${localPhone.slice(-6)}`);
  const table = page.getByRole('table', { name: 'Kitchen projects' });
  const projectLink = page.getByTestId(`kitchen-project-${project.id}`);
  const interest = page.getByTestId(`kitchen-interest-${project.id}`);
  await expect(projectLink).toBeVisible();
  await expect(table.getByText(customerName, { exact: true })).toBeVisible();
  await expect(table.getByText(`+91 ${localPhone.slice(0, 5)} ${localPhone.slice(5)}`)).toBeVisible();
  await expect(table.getByText('Fixture City').first()).toBeVisible();
  await expect(interest).toHaveValue('');
  const preview = page.getByTestId(`kitchen-project-overview-${project.id}`);
  if (await preview.isVisible()) {
    await preview.scrollIntoViewIfNeeded();
    const scroll = page.getByTestId('kitchen-page-scroll');
    const before = await scroll.evaluate(node => node.scrollTop);
    await preview.click();
    const drawer = page.getByTestId('kitchen-crm-project-drawer');
    await expect(drawer.getByText(customerName, { exact: true })).toBeVisible();
    const more = drawer.getByTestId('kitchen-crm-more-details');
    await expect(more).toHaveAttribute('aria-expanded', 'false');
    await more.click();
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    await expect(drawer.getByText('Fixture City')).toBeVisible();
    await expect(drawer.getByRole('link', { name: 'View full project' })).toBeVisible();
    const bounds = await drawer.boundingBox();
    const viewport = page.viewportSize()!;
    expect(bounds!.y).toBeGreaterThanOrEqual(-1);
    expect(bounds!.height).toBeLessThanOrEqual(viewport.height + 1);
    if (viewport.width < 768) expect(bounds!.width).toBeCloseTo(viewport.width, 0);
    await page.screenshot({ path: info.outputPath('kitchen-compact-project-drawer.png') });
    await drawer.getByTestId('kitchen-crm-project-drawer-close').click();
    await expect(drawer).toBeHidden();
    await expect(preview).toBeFocused();
    await expect.poll(() => scroll.evaluate(node => node.scrollTop)).toBeCloseTo(before, 0);
  } else {
    await expect(table.getByRole('columnheader')).toHaveText([
      'Customer / Project', 'Contact Number', 'City', 'Interior Name', 'Status', 'Action',
    ]);
  }
  expect(await interest.locator('option:not([disabled])').allTextContents()).toEqual(['Hot', 'Warm', 'Cold', 'Final']);

  await interest.selectOption('Hot');
  await expect(interest).toHaveValue('Hot');
  await expect.poll(async () => (await read()).interest_status).toBe('Hot');
  const filters = page.getByTestId('kitchen-project-filter-fields-toggle');
  if (await filters.isVisible()) {
    await expect(filters).toHaveAttribute('aria-expanded', 'false');
    await filters.click();
  }
  await page.getByTestId('kitchen-filter-city').selectOption('Fixture City');
  await page.getByTestId('kitchen-filter-status').selectOption('Hot');
  await page.getByTestId('kitchen-interior-filter').click();
  await page.getByRole('button', { name: 'Direct', exact: true }).click();
  await page.getByTestId('kitchen-date-filter').click();
  await page.getByRole('button', { name: 'Date Range', exact: true }).click();
  await page.getByTestId('kitchen-filter-from').fill('2024-12-07');
  await page.getByTestId('kitchen-filter-to').fill('2024-12-08');
  await page.getByRole('button', { name: 'Apply date' }).click();
  await expect(projectLink).toBeVisible();
  await expect(page.getByText('Showing 1–1 of 1 projects')).toBeVisible();
  const viewport = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth }));
  expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.width + 1);
  await page.screenshot({ path: info.outputPath('kitchen-stage-table-and-filters.png'), fullPage: true });
  await page.getByTestId('kitchen-filter-status').selectOption('Cold');
  await expect(page.getByText('No matching projects')).toBeVisible();
  await page.getByTestId('kitchen-reset-filters').click();
  await expect(page.getByTestId('kitchen-search')).toHaveValue('');
  await expect(page.getByTestId('kitchen-filter-status')).toHaveValue('');

  const moved = await command((await read()).version, 'move_stage', { target_stage: 'visit' });
  await command(moved.version, 'mark_lost', { reason: 'Synthetic loss reason preserved in history' });
  await page.goto(`/kitchen/lost?search=${localPhone.slice(-6)}`);
  await page.getByTestId(`kitchen-list-restore-${project.id}`).click();
  const modal = page.getByTestId('kitchen-restore-modal');
  await expect(modal).toContainText(customerName);
  await expect(modal).toContainText('Previous active stage · Visit');
  await expect(modal.getByTestId('kitchen-restore-stage')).toHaveAttribute('aria-label', 'Stage to restore to: Visit');
  await page.screenshot({ path: info.outputPath('kitchen-restore-project.png'), fullPage: true });

  await modal.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(projectLink).toBeVisible();
  await projectLink.click();
  await expect(page.getByTestId('kitchen-project-ready')).toBeAttached();
  await expect(page.getByText('Project Lost', { exact: true })).toBeVisible();
  await page.getByTestId('kitchen-project-restore').click();
  await page.getByTestId('kitchen-confirm-restore').click();
  await expect(modal).toHaveCount(0);
  await expect(page.getByText('Project Lost', { exact: true })).toHaveCount(0);
  const restored = await read();
  expect(restored.stage).toBe('visit');
  expect(restored.customer_id).toBe(project.customer_id);
  expect(restored.interest_status).toBe('Hot');
  expect(restored.activity.some((entry: { type: string }) => entry.type === 'restore_lost')).toBe(true);
  await page.goto(`/kitchen/lost?search=${localPhone.slice(-6)}`);
  await expect(page.getByText('No matching projects')).toBeVisible();
  await page.goto(`/kitchen/stages/visit?search=${localPhone.slice(-6)}`);
  await expect(projectLink).toBeVisible();
  await expect(interest).toHaveValue('Hot');
});
