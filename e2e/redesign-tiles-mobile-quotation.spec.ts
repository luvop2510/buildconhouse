import { expect, test } from '@playwright/test';
import { mockSession } from './audit-fixtures';

test('critical Ground quotation keeps editing, the next action and exports reachable on compact layouts', async ({ page }, info) => {
  const viewport = page.viewportSize()!;
  test.skip(viewport.width >= 1200, 'Responsive editor only');

  const path = '/tiles/quotation?id=mobile-quotation';
  const longName = 'Glazed porcelain outdoor floor tile with a natural stone and brushed finish';
  await mockSession(page, path, false);
  const line = {
    id: 'glazed-line', product_id: 'glazed-tile', sku: 'GLAZED-1', name: longName,
    room: 'Bathroom', size: '600 × 600', rate_sqft: 50, box_sqft: 2, offer_rate: 50,
    rate_box: 100, qty: 2, quantity_unit: 'Box', net_amount: 200,
  };
  let saved = {
    id: 'mobile-quotation', number: 'TQ-GROUND-LONG-01234', doc_type: 'tiles_quotation',
    floor_id: 'ground-floor', customer_id: 'ground-customer', customer_name: 'Quotation Customer',
    phone_snapshot: '9000000000', address_snapshot: '12 Glazed Tile Way', status: 'draft',
    items: [line], subtotal: 200, grand_total: 200, updated_at: '2026-12-01T00:00:00Z',
  };
  let pdfRequests = 0, sentRequests = 0;
  await page.route('**/api/products/glazed-tile/size-variants', route => route.fulfill({
    json: { available_sizes: [line.size], product: { id: 'glazed-tile', size: line.size, name: longName } },
  }));
  await page.route(/\/api\/quotations\/mobile-quotation(?:\?.*)?$/, async route => {
    if (route.request().method() === 'PATCH') {
      const patch = route.request().postDataJSON();
      if (patch.items) {
        const items = patch.items.map((item: typeof line) => ({ ...item, net_amount: item.qty * item.rate_box }));
        const total = items.reduce((sum: number, item: typeof line) => sum + item.net_amount, 0);
        saved = { ...saved, ...patch, items, subtotal: total, grand_total: total };
      } else {
        saved = { ...saved, ...patch };
      }
    }
    await route.fulfill({ json: saved });
  });
  await page.route('**/api/quotations/mobile-quotation/mark-sent', route => {
    sentRequests++;
    return route.fulfill({ json: { ...saved, status: 'sent' } });
  });
  await page.route('**/api/quotations/mobile-quotation/pdf', route => {
    pdfRequests++;
    expect(route.request().headers()['x-floor-id']).toBe('ground-floor');
    expect(saved.address_snapshot).toBe('12 Glazed Tile Way');
    expect(saved.items[0]).toMatchObject({ room: 'Upper Terrace', qty: 3, offer_rate: 45, rate_box: 90, net_amount: 270 });
    return route.fulfill({
      contentType: 'application/pdf',
      headers: { 'Content-Disposition': 'attachment; filename="Ground-Quotation.pdf"' },
      body: '%PDF-1.4 quotation fixture',
    });
  });

  await page.goto(path);
  const number = page.getByTestId('tiles-mobile-document-number');
  await expect(number).toHaveText(saved.number);
  expect(await number.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  if (viewport.width < 768) await expect(page.locator('[data-testid^="bottom-nav-"]')).toHaveCount(0);
  await expect(page.getByTestId('tiles-quotation-status')).toHaveText('Draft');
  const dock = page.getByTestId('tiles-mobile-workflow-dock');
  const primary = dock.getByRole('button', { name: 'Place Order' });
  await expect(primary).toBeVisible();
  await expect(dock.getByRole('button')).toHaveCount(1);
  expect((await dock.boundingBox())!.height).toBeLessThanOrEqual(80);

  const customer = page.getByRole('button', { name: 'Customer details', exact: true });
  await customer.click();
  await expect(customer).toHaveAttribute('aria-expanded', 'false');
  await expect(customer).toContainText(saved.customer_name);
  const address = page.getByTestId('mobile-address');
  await expect(address).not.toBeVisible();
  await customer.click();
  await expect(address).toHaveValue(saved.address_snapshot);

  const controls = page.getByTestId('workspace-controls-toggle');
  const editor = page.getByTestId('tiles-mobile-editor-scroll');
  const expandedHeight = (await editor.boundingBox())!.height;
  await controls.click();
  await expect(controls).toHaveAccessibleName('Show controls');
  await expect(number).toBeHidden();
  await expect(dock).toBeHidden();
  await expect.poll(async () => (await editor.boundingBox())!.height).toBeGreaterThan(expandedHeight + 65);
  await expect(address).toHaveValue(saved.address_snapshot);
  await controls.click();
  await expect(number).toHaveText(saved.number);
  await expect(primary).toBeVisible();

  const productName = page.getByTestId('mobile-name-0');
  await expect(productName).toHaveValue(longName);
  expect(await productName.evaluate(node => node.scrollHeight <= node.clientHeight + 1)).toBe(true);
  const area = page.getByTestId('mobile-area-0');
  await area.fill('Upper Terrace');
  await expect(dock).toBeHidden();
  await page.getByTestId('mobile-offerRate-0').fill('45');
  const quantity = page.getByTestId('mobile-totalBox-0');
  await quantity.fill('3');
  await quantity.blur();
  await expect(page.getByTestId('tiles-mobile-total')).toHaveText('₹270.00');
  await expect.poll(() => saved.items[0]).toMatchObject({ room: 'Upper Terrace', qty: 3, offer_rate: 45 });

  const more = page.getByRole('button', { name: 'More actions', exact: true });
  await more.click();
  const menu = page.getByRole('menu', { name: 'More actions', exact: true });
  await expect(menu.getByRole('menuitem', { name: 'Share PDF' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Download Excel' })).toBeVisible();
  await menu.getByRole('menuitem', { name: 'Mark as sent' }).click();
  const confirmation = page.getByTestId('mark-quotation-sent-sheet');
  await expect(confirmation).toBeVisible();
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(sentRequests).toBe(0);

  await more.click();
  const download = page.waitForEvent('download');
  await menu.getByRole('menuitem', { name: 'Download PDF', exact: true }).click();
  if (await page.evaluate(() => /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
    await page.getByTestId('mobile-file-download').click();
  }
  expect((await download).suggestedFilename()).toBe('Ground-Quotation.pdf');
  expect(pdfRequests).toBe(1);
  await page.reload();
  await expect(page.getByTestId('mobile-address')).toHaveValue(saved.address_snapshot);
  await expect(area).toHaveValue('Upper Terrace');
  await expect(page.getByTestId('tiles-mobile-total')).toHaveText('₹270.00');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: info.outputPath('ground-quotation-after.png'), animations: 'disabled' });
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page).toHaveURL(url => url.pathname === '/tiles');
});
