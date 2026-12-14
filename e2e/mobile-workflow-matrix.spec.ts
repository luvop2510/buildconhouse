import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import { join } from 'node:path';
import { kitchenCRMReadFixture, mockSession } from './audit-fixtures';

async function fitsWidth(page: Page, element: Locator) {
  await element.scrollIntoViewIfNeeded();
  const bounds = await element.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width + 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
}

async function capture(page: Page, scenario: string, info: TestInfo) {
  const directory = process.env.BUILDCON_SCREENSHOT_DIR;
  const phase = process.env.BUILDCON_SCREENSHOT_PHASE;
  if (directory && (phase === 'before' || phase === 'after') && ['iphone-390', 'ipad-820', 'desktop-1440'].includes(info.project.name)) {
    await page.evaluate(() => document.fonts.ready.then(() => null));
    await page.screenshot({ path: join(directory, `${scenario}-${info.project.name}-${phase}.png`) });
  }
}

test('Ground quotation keeps a long product name and quantities inside the workspace', async ({ page }, info) => {
  const path = '/tiles/quotation?id=layout-quote';
  const name = 'Glazed porcelain floor tile · Sandstone matt';
  await mockSession(page, path, false);
  await page.route('**/api/referrers**', route => route.fulfill({ json: [] }));
  await page.route('**/api/products/layout-tile/size-variants', route => route.fulfill({ json: { available_sizes: ['600 × 600'] } }));
  await page.route('**/api/quotations/layout-quote**', route => route.fulfill({ json: {
    id: 'layout-quote', number: 'TQ-2026-0148', doc_type: 'tiles_quotation', status: 'draft',
    floor_id: 'ground-floor', customer_id: 'layout-customer', customer_name: 'Nirva Design Studio',
    address_snapshot: 'Sample Project, Rajkot', phone_snapshot: '9000000123',
    transportation_fee: 450, subtotal: 24800, grand_total: 25250, updated_at: '2026-12-13T05:00:00Z',
    items: [{ id: 'layout-line', product_id: 'layout-tile', name, sku: 'GP-600-SAND',
      room: 'Living Room', size: '600 × 600', finish: 'Matt', rate_sqft: 62, rate_box: 1240,
      rate_offer: 1200, qty: 20, quantity_unit: 'Box', net_amount: 24800 }],
  } }));
  await page.goto(path);
  const productName = page.getByRole('button', { name: `Change product from ${name}`, exact: true });
  await expect(productName).toBeVisible();
  await fitsWidth(page, productName);
  await capture(page, 'ground-quotation', info);
});

test('Kitchen stage shows the customer, project reference, and a reachable details control', async ({ page }, info) => {
  const path = '/kitchen/stages/lead';
  await mockSession(page, path, false, { floorId: 'second-floor' });
  const rows = [
    ['kit-101', 'Aadhya Shah', 'KIT-2026-0101', 'Rajkot', 'Nirva Design Studio', 'Hot'],
    ['kit-102', 'Dev Patel', 'KIT-2026-0102', 'Jamnagar', 'Direct', 'Warm'],
    ['kit-103', 'Riya Joshi', 'KIT-2026-0103', 'Rajkot', 'Banyan Interiors', 'Cold'],
  ].map(([id, name, reference, city, interior_name, interest_status], index) => ({
    id, reference, customer_id: `customer-${id}`, customer: { id: `customer-${id}`, name, phone: `900000020${index}`, city },
    interior_name, interest_status, project_type: 'Residential', stage: 'lead', status: 'New', version: 1,
    lead: { status: 'New' }, assignments: {}, design_revision_count: 0, site_visit_count: 0, permissions: { can_update: true },
  }));
  await page.route('**/api/kitchen-projects**', route => {
    const endpoint = new URL(route.request().url()).pathname;
    if (endpoint.endsWith('/configuration')) return route.fulfill({ json: { version: 1, department_manager_user_ids: [] } });
    return route.fulfill({ json: endpoint.endsWith('/crm/projects')
      ? { rows, total: rows.length, page: 1, limit: 25, cities: ['Rajkot', 'Jamnagar'], interiors: [] }
      : kitchenCRMReadFixture(endpoint) ?? { rows, total: rows.length, page: 1, limit: 25 } });
  });
  await page.goto(path);
  const row = page.getByTestId('kitchen-compact-list').getByRole('row').filter({ hasText: 'Aadhya Shah' });
  await expect(row).toContainText('KIT-2026-0101');
  await expect(row).toContainText('Rajkot');
  await expect(row).toContainText('Nirva Design Studio');
  const details = row.getByTestId('kitchen-project-kit-101');
  await fitsWidth(page, details);
  if (process.env.BUILDCON_SCREENSHOT_PHASE !== 'before') {
    const headers = page.getByTestId('kitchen-compact-list').getByRole('columnheader');
    await expect(headers).toHaveCount(page.viewportSize()!.width >= 1366 ? 6 : 0);
  }
  await capture(page, 'kitchen-leads', info);
});
