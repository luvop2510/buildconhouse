import { expect, test, type Page } from '@playwright/test';
import { mockSession } from './audit-fixtures';

const image = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60"><rect width="120" height="60" fill="#987654"/></svg>')}`;
const glossy = { id: 'finish-glossy', sku: 'GLOSS', name: 'Crystal tile glossy', size: '600x600', finish: 'Glossy', price: 180, images: [image], specs: { rate_unit: 'pcs' } };
const matt = { id: 'finish-matt', sku: 'MATT', name: 'Crystal tile matt', size: '600x600', finish: 'Matt', price: 160, images: [image], specs: { rate_unit: 'pcs' }, variants: [{ ...glossy, image }] };

async function fixtures(page: any) {
  await mockSession(page, '/tiles/selection', false, { seedStorageOnce: true });
  await page.route('**/api/products?**', (route: any) => route.fulfill({ json: { items: [matt], total: 1 } }));
  await page.route('**/api/products/finish-matt', (route: any) => route.fulfill({ json: matt }));
  await page.route('**/api/products/finish-matt/size-variants', (route: any) => route.fulfill({ json: { available_sizes: [matt.size], product: matt } }));
  await page.route('**/api/products/finish-glossy/size-variants', (route: any) => route.fulfill({ json: { available_sizes: [glossy.size], product: { ...glossy, variants: [{ ...matt, image }] } } }));
  await page.route('**/api/quotations?**', (route: any) => route.fulfill({ json: [] }));
}

function rate(page: any) { return page.locator('[data-testid="tiles-rate-0"], [data-testid="tiles-offer-rate-0"], [data-testid="mobile-offerRate-0"]'); }
function finish(page: any) { return page.locator('[data-testid="tiles-finish-0"], [data-testid="mobile-tiles-finish-0"]'); }
function boxRate(page: any) { return page.locator('[data-testid="tiles-rate-box-0"], [data-testid="mobile-rate-box-0"]'); }

async function exportDocument(page: Page, format: 'pdf' | 'xlsx') {
  const more = page.getByTestId('tiles-mobile-menu');
  if (await more.isVisible()) {
    await more.click();
    await page.getByRole('menuitem', { name: format === 'pdf' ? 'Download PDF' : 'Download Excel', exact: true }).click();
  } else {
    await page.getByRole('button', { name: format === 'pdf' ? /^Generate (selection|quotation) PDF$/ : /^Download Excel$/ }).click();
  }
}

async function downloadDocument(page: Page, format: 'pdf' | 'xlsx') {
  const download = page.waitForEvent('download');
  await exportDocument(page, format);
  if (await page.evaluate(() => /iPhone|iPad|iPod|Android/i.test(navigator.userAgent) || navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
    await page.getByTestId('mobile-file-download').click();
  }
  expect((await download).suggestedFilename()).toMatch(new RegExp(`\\.${format}$`));
}

test('critical legacy branded square-foot tile keeps its price basis in picker and quotation', async ({ page }) => {
  await fixtures(page);
  const product = { ...matt, id: 'legacy-square-foot', sku: 'LEGACY-SQFT', name: 'Legacy branded tile', price: 100, mrp: 100, variants: [], specs: { rate_per_sqft: 100, sqft_per_box: 4, pcs_per_box: '4' } };
  await page.route('**/api/products?**', route => route.fulfill({ json: { items: [product], total: 1 } }));
  await page.route('**/api/products/legacy-square-foot/size-variants', route => route.fulfill({ json: { available_sizes: [product.size], product } }));
  await page.goto('/tiles/quotation');
  await page.getByRole('button', { name: 'Select a product', exact: true }).first().click();
  const card = page.getByTestId('tiles-picker-card-legacy-square-foot');
  await expect(card).toContainText('per sq.ft');
  await card.click();
  await expect(rate(page)).toHaveValue('100');
  await expect(boxRate(page)).toHaveText('₹400.00');
  await expect(page.locator('[data-testid="tiles-quantity-unit-0"], [data-testid="mobile-quantity-unit-0"]')).toContainText('Box');
  await expect(page.locator('[data-testid="tiles-total-0"], [data-testid="mobile-total-0"]')).toHaveValue('400');
});

test('square-foot tile uses billable area until verified box coverage is entered', async ({ page }) => {
  await fixtures(page);
  const product = { ...matt, id: 'direct-square-foot', sku: 'SQFT', name: 'Loose tile', price: 220, variants: [], specs: { price_unit: 'sqft' } };
  await page.route('**/api/products?**', route => route.fulfill({ json: { items: [product], total: 1 } }));
  await page.route('**/api/products/direct-square-foot/size-variants', route => route.fulfill({ json: { available_sizes: [product.size], product } }));
  await page.goto('/tiles/quotation');
  await page.getByRole('button', { name: 'Select a product', exact: true }).first().click();
  await page.getByTestId('tiles-picker-card-direct-square-foot').click();
  const unit = page.locator('[data-testid="tiles-quantity-unit-0"], [data-testid="mobile-quantity-unit-0"]');
  const quantity = page.locator('[data-testid="tiles-total-box-0"], [data-testid="mobile-totalBox-0"]');
  const total = page.locator('[data-testid="tiles-total-0"], [data-testid="mobile-total-0"]');
  await expect(rate(page)).toHaveValue('220');
  await expect(boxRate(page)).toHaveText('—');
  await expect(unit).toHaveText('Sq. Ft.');
  await quantity.fill('12.5');
  await expect(total).toHaveValue('2750');
  await page.getByRole('button', { name: 'Use boxes' }).click();
  const dialog = page.getByRole('dialog', { name: 'Enter box coverage' });
  const apply = dialog.getByRole('button', { name: 'Apply box coverage' });
  await expect(apply).toBeDisabled();
  await dialog.getByLabel('Verified square feet per box').fill('4');
  await apply.click();
  await expect(unit).toHaveText('Box');
  await expect(quantity).toHaveValue('4');
  await expect(total).toHaveValue('3520');
  await expect(boxRate(page)).toHaveText('₹880.00');
});

test('Granoland quotes use the same verified packaging in boxes and square feet', async ({ page }) => {
  await fixtures(page);
  const product = { ...matt, id: 'granoland-confirmed', sku: 'GRANOLAND-CONFIRMED', name: 'BOOST PEARL CEMENTO', brand_name: 'GRANOLAND', size: '600 × 1200', price: 85, mrp: 85, variants: [], specs: { price_unit: 'sqft', sqft_per_box: 15.5, pcs_per_box: '2' } };
  const held = { ...product, id: 'granoland-held', sku: 'GRANOLAND-HELD', name: 'RIGATO MOCHA STONA', price: 0, mrp: 0, price_unknown: true };
  await page.route('**/api/products?**', route => route.fulfill({ json: { items: [held, product], total: 2 } }));
  await page.route('**/api/products/granoland-confirmed/size-variants', route => route.fulfill({ json: { available_sizes: [product.size], product } }));
  await page.goto('/tiles/quotation');
  await page.getByRole('button', { name: 'Select a product', exact: true }).first().click();
  const heldCard = page.getByTestId('tiles-picker-card-granoland-held');
  await expect(heldCard).toContainText('Verify supplier rate');
  await heldCard.click();
  await expect(page.getByText('Verify the supplier rate for RIGATO MOCHA STONA in the catalogue before adding this tile.')).toBeVisible();
  await page.getByTestId('tiles-picker-card-granoland-confirmed').click();

  const unit = page.locator('[data-testid="tiles-quantity-unit-0"], [data-testid="mobile-quantity-unit-0"]');
  const quantity = page.locator('[data-testid="tiles-total-box-0"], [data-testid="mobile-totalBox-0"]');
  const total = page.locator('[data-testid="tiles-total-0"], [data-testid="mobile-total-0"]');
  await expect(rate(page)).toHaveValue('85');
  await expect(boxRate(page)).toHaveText('₹1,317.50');
  await expect(page.getByText('2 pcs/box · 15.5 sq. ft./box')).toBeVisible();
  await quantity.fill('2');
  await expect(total).toHaveValue('2635');
  await page.getByRole('button', { name: 'Use sq. ft.', exact: true }).click();
  await expect(unit).toHaveText('Sq. Ft.');
  await expect(quantity).toHaveValue('31');
  await expect(total).toHaveValue('2635');
  await quantity.fill('100');
  await expect(total).toHaveValue('8500');
  await expect(boxRate(page)).toHaveText('₹1,317.50');

  await page.getByRole('button', { name: 'Use boxes', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Use full boxes' });
  await expect(dialog.getByText('15.5 sq. ft. per box')).toBeVisible();
  await dialog.getByRole('button', { name: 'Use boxes', exact: true }).click();
  await expect(unit).toHaveText('Box');
  await expect(quantity).toHaveValue('7');
  await quantity.fill('5');
  await expect(total).toHaveValue('6587.5');
});

test('Tiles Quotation displays the changing offer per box when the quantity is in pieces', async ({ page }) => {
  await fixtures(page);
  const product = { ...matt, specs: { rate_unit: 'pcs', pcs_per_box: '6' } };
  await page.route('**/api/products?**', route => route.fulfill({ json: { items: [product], total: 1 } }));
  await page.goto('/tiles/quotation');
  await page.getByRole('button', { name: 'Select a product', exact: true }).first().click();
  await page.getByTestId('tiles-picker-card-finish-matt').click();
  const quantity = page.locator('[data-testid="tiles-total-box-0"], [data-testid="mobile-totalBox-0"]');
  const total = page.locator('[data-testid="tiles-total-0"], [data-testid="mobile-total-0"]');
  await expect(boxRate(page)).toHaveText('₹960.00');
  await quantity.fill('2');
  await rate(page).fill('175');
  await expect(boxRate(page)).toHaveText('₹1,050.00');
  await expect(total).toHaveValue('350');
});

test('critical imported piece price, optimistic finish and back navigation', async ({ page }) => {
  await fixtures(page);
  let release: () => void = () => {};
  const waiting = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/products/finish-glossy', async route => { await waiting; await route.fulfill({ json: glossy }); });
  await page.goto('/tiles/selection');
  await page.getByRole('button', { name: 'Select a product', exact: true }).first().click();
  await page.getByTestId('tiles-picker-card-finish-matt').click();
  await expect(rate(page)).toHaveValue('160');
  await expect(finish(page)).toContainText('Matt');
  await finish(page).click();
  await page.getByRole('button', { name: 'Glossy', exact: true }).click();
  await expect(finish(page)).toContainText('Glossy');
  await expect(page.getByText('Updating rate…')).toBeVisible();
  release();
  await expect(rate(page)).toHaveValue('180');
  await expect(page.getByText('Updating rate…')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.getByTestId('tiles-back').click();
  await expect(page).toHaveURL(/\/tiles(?:\?.*)?$/);
});

test('critical older selection corrects recorded piece unit without changing the rate', async ({ page }) => {
  await fixtures(page);
  const doc = { id: 'legacy', number: 'T-1', doc_type: 'tiles_selection', floor_id: 'ground-floor', status: 'draft', customer_name: 'Customer', updated_at: '2026-11-01T00:00:00Z', items: [{ id: 'line', product_id: matt.id, sku: matt.sku, name: matt.name, image, size: matt.size, rate_sqft: 160, offer_rate: 160, rate_box: 160, qty: 1, quantity_unit: 'Box', price_basis: 'sqft' }] };
  await page.route(/\/api\/quotations\/legacy(?:\?.*)?$/, route => route.fulfill({ json: doc }));
  await page.goto('/tiles/selection?id=legacy');
  await expect(rate(page)).toHaveValue('160');
});

test('critical saved quotation retains its recorded quantity unit and rate after a catalogue edit', async ({ page }) => {
  await fixtures(page);
  const product = { ...matt, id: 'piece220', sku: 'PIECE220', name: 'Piece tile', price: 220, mrp: 220, specs: { price_unit: 'per piece' } };
  await page.route('**/api/products/piece220/size-variants', route => route.fulfill({ json: { available_sizes: [product.size], product } }));
  await page.route('**/api/products/unit-missing/size-variants', route => route.fulfill({ json: { available_sizes: [product.size], product: { ...product, id: 'unit-missing', specs: {} } } }));
  const doc = { id: 'piece-quote', doc_type: 'tiles_quotation', floor_id: 'ground-floor', status: 'draft', customer_name: 'Customer', updated_at: '2026-11-01T00:00:00Z', items: [{ id: 'line', product_id: product.id, sku: product.sku, name: product.name, image, size: product.size, mrp: 220, rate_sqft: 220, offer_rate: 100, rate_box: 220, qty: 1, quantity_unit: 'Box', price_basis: 'sqft' }, { id: 'line-2', product_id: product.id, sku: product.sku, name: product.name, image, size: product.size, rate_box: 220, offer_rate: 100, qty: 1, quantity_unit: 'Box', price_basis: 'sqft' }] };
  doc.items.push({ id: 'line-3', product_id: 'unit-missing', sku: product.sku, name: product.name, image, size: product.size, rate_box: 220, offer_rate: 100, qty: 1, quantity_unit: 'Box', price_basis: 'sqft' });
  doc.items.push({ id: 'line-4', product_id: 'unit-missing', sku: product.sku, name: product.name, image, size: product.size, rate_box: 220, offer_rate: 100, qty: 1 } as any);
  await page.route(/\/api\/quotations\/piece-quote(?:\?.*)?$/, route => route.fulfill({ json: doc }));
  await page.goto('/tiles/quotation?id=piece-quote');
  const offer = page.locator('[data-testid="tiles-offer-rate-0"], [data-testid="mobile-offerRate-0"]');
  const total = page.locator('[data-testid="tiles-total-0"], [data-testid="mobile-total-0"]');
  await expect(offer).toHaveValue('100');
  await expect(total).toHaveValue('220');
  await expect(page.locator('[data-testid="tiles-quantity-unit-0"], [data-testid="mobile-quantity-unit-0"]')).toHaveText('Box');
  await expect(page.locator('[data-testid="tiles-quantity-unit-1"], [data-testid="mobile-quantity-unit-1"]')).toHaveText('Box');
  await expect(page.locator('[data-testid="tiles-quantity-unit-2"], [data-testid="mobile-quantity-unit-2"]')).toHaveText('Box');
  await expect(page.locator('[data-testid="tiles-total-2"], [data-testid="mobile-total-2"]')).toHaveValue('220');
  await expect(page.locator('[data-testid="tiles-quantity-unit-3"], [data-testid="mobile-quantity-unit-3"]')).toHaveText('Box');
});

test('critical saved box rate and transportation stay in sync with the quotation export', async ({ page }) => {
  await fixtures(page);
  const doc = {
    id: 'boxed-quote', number: 'T-3', doc_type: 'tiles_quotation', floor_id: 'ground-floor', status: 'draft',
    customer_id: 'customer', customer_name: 'Customer', address_snapshot: '12 Ring Road', updated_at: '2026-11-01T00:00:00Z',
    subtotal: 8500, discount_total: 500, grand_total: 8100, transportation_fee: 100,
    items: [{ id: 'line', product_id: matt.id, sku: matt.sku, name: matt.name, image, size: matt.size, finish: 'Matt', rate_sqft: 140, offer_rate: 120, rate_box: 1700, unit_price: 1700, box_sqft: 16, qty: 5, net_amount: 8000, quantity_unit: 'Box', price_basis: 'sqft' }],
  };
  let saves = 0;
  let saved = { ...doc, transportation: null as { status: string | null; amount: number | null; note: string } | null };
  await page.route(/\/api\/quotations\/boxed-quote(?:\?.*)?$/, async route => {
    if (route.request().method() === 'PATCH') {
      saves += 1;
      const payload = route.request().postDataJSON();
      expect(payload).not.toHaveProperty('items');
      expect(payload.transportation_fee).toBe(payload.transportation.amount ?? 0);
      saved = { ...saved,
        transportation: payload.transportation,
        transportation_fee: payload.transportation_fee,
        grand_total: 8000 + payload.transportation_fee,
        updated_at: new Date(Date.UTC(2026, 10, 1, 0, 0, saves)).toISOString(),
      };
    }
    await route.fulfill({ json: saved });
  });
  await page.route('**/api/quotations/boxed-quote/xlsx', route => route.fulfill({ contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', body: 'mock workbook' }));
  await page.route('**/api/quotations/boxed-quote/pdf', route => route.fulfill({ contentType: 'application/pdf', body: '%PDF-1.4 mock document' }));
  await page.goto('/tiles/quotation?id=boxed-quote');
  const boxRate = page.locator('[data-testid="tiles-rate-box-0"], [data-testid="mobile-rate-box-0"]');
  const transportation = page.locator('[data-testid="tiles-transportation-fee"], [data-testid="mobile-transportation-fee"]');
  const status = page.getByTestId('tiles-transportation-status');
  const note = page.getByTestId('tiles-transportation-note');
  await expect(boxRate).toContainText(/₹\s*1,920/);
  await expect(page.getByText("16 sq.ft / box", { exact: true })).toHaveCount(0);
  await expect(transportation).toHaveValue('100');
  // The desktop summary uses separate cells for the label and amount.
  const grandTotal = page.getByText(/^Total quote$/i).locator(await page.getByTestId('tiles-mobile-menu').isVisible() ? '..' : '../..');
  await expect(grandTotal).toBeVisible();
  await expect(grandTotal).toContainText(/₹\s*8,100/);
  expect((await boxRate.boundingBox())!.y).toBeLessThan((await transportation.boundingBox())!.y);
  expect((await transportation.boundingBox())!.y).toBeLessThan((await grandTotal.boundingBox())!.y);

  await downloadDocument(page, 'xlsx');
  expect(saves).toBe(0);

  await transportation.fill('240');
  await expect(grandTotal).toContainText(/₹\s*8,240/);
  await expect.poll(() => saves).toBe(1);
  expect(saved.transportation).toEqual({ status: null, amount: 240, note: '' });
  await expect(boxRate).toContainText(/₹\s*1,920/);

  for (const scenario of [
    { label: 'Not Paid / Pending', status: 'pending', amount: 2500, note: '', total: '10,500' },
    { label: 'Paid', status: 'paid', amount: 1500, note: '', total: '9,500' },
    { label: 'Charges To Be Decided', status: 'to_be_decided', amount: null, note: 'Charges depend on the final delivery location.', total: '8,000' },
    { label: 'Customer Will Arrange Transportation', status: 'customer_arranged', amount: null, note: 'Customer will arrange delivery.', total: '8,000' },
    { label: 'Custom', status: 'custom', amount: null, note: 'Transportation extra as per actual delivery charges.', total: '8,000' },
  ]) {
    await status.click();
    await page.getByRole('menuitem', { name: scenario.label, exact: true }).click();
    if (scenario.amount !== null) await transportation.fill(String(scenario.amount));
    if (scenario.note) await note.fill(scenario.note);
    await expect.poll(() => saved.transportation).toEqual({ status: scenario.status, amount: scenario.amount, note: scenario.note });
    await expect(grandTotal).toContainText(new RegExp(`₹\\s*${scenario.total}`));
  }

  await page.reload();
  await expect(status).toHaveAccessibleName('Custom');
  await expect(note).toHaveValue('Transportation extra as per actual delivery charges.');
  await expect(transportation).toHaveValue('');
  await downloadDocument(page, 'pdf');
  await downloadDocument(page, 'xlsx');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});

test('critical offer changes replace a manually entered total', async ({ page }) => {
  await fixtures(page);
  const doc = { id: 'price-edit', number: 'T-2', doc_type: 'tiles_quotation', floor_id: 'ground-floor', status: 'draft', customer_name: 'Customer', updated_at: '2026-11-01T00:00:00Z', items: [{ id: 'line', product_id: matt.id, sku: matt.sku, name: matt.name, image, size: matt.size, offer_rate: 160, rate_box: 160, unit_price: 160, qty: 2, quantity_unit: 'Pieces', price_basis: 'piece' }] };
  await page.route(/\/api\/quotations\/price-edit(?:\?.*)?$/, route => route.fulfill({ json: doc }));
  await page.goto('/tiles/quotation?id=price-edit');
  await expect(page.getByLabel('Reference', { exact: true })).toHaveCount(0);
  const total = page.locator('[data-testid="tiles-total-0"], [data-testid="mobile-total-0"]');
  const offer = page.locator('[data-testid="tiles-offer-rate-0"], [data-testid="mobile-offerRate-0"]');
  await expect(total).toHaveValue('320');
  await total.fill('999');
  await offer.fill('180');
  await expect(total).toHaveValue('360');
});

test('critical staff names are selectable for document attribution', async ({ page }) => {
  await fixtures(page);
  await page.route('**/api/quotations/staff-names', route => route.fulfill({ json: [{ id: 'one', full_name: 'First Staff' }, { id: 'two', full_name: 'Second Staff' }] }));
  await page.goto('/tiles/selection');
  await expect(page.getByLabel('Reference', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Customer name', { exact: true })).toBeVisible();
  if (await page.getByTestId('tiles-mobile-menu').isVisible()) await page.getByRole('button', { name: 'Document details', exact: true }).click();
  await page.getByRole('button', { name: 'Choose attended by' }).click();
  await page.getByRole('button', { name: 'Second Staff' }).click();
  await expect(page.getByLabel('Attended by', { exact: true })).toHaveValue('Second Staff');
  await page.getByRole('button', { name: 'Choose prepared by' }).click();
  await page.getByRole('button', { name: 'First Staff' }).click();
  await expect(page.getByLabel('Prepared by', { exact: true })).toHaveValue('First Staff');
});

test('critical finish selection restores the previous value if loading fails', async ({ page }) => {
  await fixtures(page);
  await page.route('**/api/products/finish-glossy', route => route.fulfill({ status: 503, json: { detail: 'Finish unavailable' } }));
  await page.goto('/tiles/selection');
  await page.getByRole('button', { name: 'Select a product', exact: true }).first().click();
  await page.getByTestId('tiles-picker-card-finish-matt').click();
  await expect(finish(page)).toContainText('Matt');
  await finish(page).click();
  await page.getByRole('button', { name: 'Glossy', exact: true }).click();
  await expect(finish(page)).toContainText('Matt');
  await expect(rate(page)).toHaveValue('160');
  await expect(page.getByText('Finish unavailable', { exact: true })).toBeVisible();
});

test('critical mobile selection scrolls down and back up over product fields', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 700 });
  await fixtures(page);
  const items = Array.from({ length: 8 }, (_, i) => ({ id: `line-${i}`, product_id: matt.id, sku: matt.sku, name: `Tile ${i + 1}`, image, size: matt.size, rate_sqft: 160, qty: 1, quantity_unit: 'Box' }));
  await page.route(/\/api\/quotations\/long-selection(?:\?.*)?$/, route => route.fulfill({ json: { id: 'long-selection', doc_type: 'tiles_selection', status: 'draft', customer_name: 'Customer', updated_at: '2026-11-01T00:00:00Z', items } }));
  await page.goto('/tiles/selection?id=long-selection');
  const scroll = page.getByTestId('tiles-mobile-editor-scroll');
  await expect(page.getByTestId('mobile-name-0')).toHaveValue('Tile 1');
  await page.getByTestId('mobile-name-0').hover();
  await page.mouse.wheel(0, 2000);
  await expect.poll(() => scroll.evaluate(node => node.scrollTop)).toBeGreaterThan(500);
  await page.getByTestId('mobile-name-4').hover();
  const before = await scroll.evaluate(node => node.scrollTop);
  await page.mouse.wheel(0, -1500);
  await expect.poll(() => scroll.evaluate(node => node.scrollTop)).toBeLessThan(before);
});

test('critical long selections scroll both ways with touch or wheel input', async ({ browser, browserName }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 700 }, isMobile: browserName === 'chromium', hasTouch: true });
  const page = await context.newPage();
  await fixtures(page);
  const items = Array.from({ length: 8 }, (_, i) => ({ id: `touch-${i}`, product_id: matt.id, sku: matt.sku, name: `Tile ${i + 1}`, image, size: matt.size, rate_sqft: 160, qty: 1, quantity_unit: 'Box' }));
  await page.route(/\/api\/quotations\/touch-selection(?:\?.*)?$/, route => route.fulfill({ json: { id: 'touch-selection', doc_type: 'tiles_selection', status: 'draft', customer_name: 'Customer', updated_at: '2026-11-01T00:00:00Z', items } }));
  await page.goto('/tiles/selection?id=touch-selection');
  const scroll = page.getByTestId('tiles-mobile-editor-scroll');
  await expect(page.getByTestId('mobile-name-0')).toHaveValue('Tile 1');
  // Only Chromium exposes native touch swipes through Playwright's CDP session.
  const cdp = browserName === 'chromium' ? await context.newCDPSession(page) : null;
  async function swipe(start: number, end: number) {
    if (!cdp) {
      await page.mouse.move(200, start);
      await page.mouse.wheel(0, start - end);
      return;
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 200, y: start }] });
    for (let i = 1; i <= 8; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 200, y: start + (end - start) * i / 8 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
  await swipe(450, 180);
  await expect.poll(() => scroll.evaluate(node => node.scrollTop)).toBeGreaterThan(100);
  const before = await scroll.evaluate(node => node.scrollTop);
  await swipe(180, 450);
  await expect.poll(() => scroll.evaluate(node => node.scrollTop)).toBeLessThan(before);
  await context.close();
});

for (const docType of ['tiles_selection', 'tiles_quotation']) test(`critical ${docType} product detail shows dimensions only in the Size field`, async ({ page }, info) => {
  await fixtures(page);
  const name = 'DELICATO GREY - Matt (1200X1800)';
  const doc = { id: 'size-display', number: 'T-SIZE', doc_type: docType, floor_id: 'ground-floor', status: 'draft',
    customer_name: 'Synthetic size display', updated_at: '2026-11-16T00:00:00Z', items: [{ id: 'line', product_id: matt.id,
      sku: 'DELICATO-GREY-MATT', name, image, size: '1200X1800', offer_rate: 160, unit_price: 160, qty: 1, quantity_unit: 'Pieces', price_basis: 'piece' }] };
  await page.route(/\/api\/quotations\/size-display(?:\?.*)?$/, route => route.fulfill({ json: doc }));
  await page.route('**/api/products/finish-matt/size-variants', route => route.fulfill({ json: {
    product: { ...matt, name, size: '1200X1800' }, available_sizes: ['1200X1800', '600X600'],
  } }));
  await page.goto(`/tiles/${docType === 'tiles_selection' ? 'selection' : 'quotation'}?id=size-display`);
  const displayName = page.locator('[data-testid="tiles-product-0-name"], [data-testid="mobile-name-0"]');
  await expect(displayName).toHaveValue('DELICATO GREY - Matt');
  await expect(page.locator('[data-testid="tiles-size-0"], [data-testid="mobile-size-0"]')).toContainText('1200X1800');
  expect(doc.items[0].name).toBe(name);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: info.outputPath(`${docType}-clean-product-name.png`), fullPage: true });
});

test('critical same-size Kenzo prices are separately selectable by SKU', async ({ page }) => {
  await fixtures(page);
  const alternative = { id: 'kenzo-200', sku: 'KENZO-SQ10-60X300-2', name: 'SQ 10 (60X300)', size: '60X300', price: 200, mrp: 200, image, specs: { price_unit: 'per piece' } };
  const product = { ...alternative, id: 'kenzo-180', sku: 'KENZO-SQ10-60X300', price: 180, mrp: 180, images: [image], variants: [alternative] };
  await page.route('**/api/products?**', route => route.fulfill({ json: { items: [product], total: 1 } }));
  await page.route('**/api/products/kenzo-200', route => route.fulfill({ json: { ...alternative, images: [image] } }));
  await page.route('**/api/products/kenzo-200/size-variants', route => route.fulfill({ json: { product: alternative, available_sizes: ['60X300'] } }));
  await page.goto('/tiles/selection');
  await page.getByRole('button', { name: 'Select a product', exact: true }).first().click();
  await expect(page.getByTestId('tiles-picker-card-kenzo-180')).toContainText('180');
  await expect(page.getByTestId('tiles-picker-rate-kenzo-200')).toContainText('200');
  await page.getByTestId('tiles-picker-rate-kenzo-200').click();
  await expect(rate(page)).toHaveValue('200');
});

test('PROGETTO picker selects the exact alternate finish and size', async ({ page }) => {
  await fixtures(page);
  const nova = { id: 'progetto-nova', sku: 'QT-PROGETTO-NOVA-800X1600', name: 'DELICATO GREY',
    finish: 'Nova', size: '800X1600', price: 195, mrp: 195, image,
    specs: { price_unit: 'sqft', sqft_per_box: 27.55, pcs_per_box: '2' } };
  const glossySameSize = { ...nova, id: 'progetto-glossy-small', sku: 'QT-PROGETTO-GLOSSY-800X1600', finish: 'Glossy' };
  const product = { ...nova, id: 'progetto-glossy', sku: 'QT-PROGETTO-GLOSSY-1200X1800',
    finish: 'Glossy', size: '1200X1800', price: 215, mrp: 215, images: [image],
    available_sizes: [nova.size, '1200X1800'], variants: [nova, glossySameSize] };
  await page.route('**/api/products?**', route => route.fulfill({ json: { items: [product], total: 1 } }));
  await page.route('**/api/products/progetto-nova', route => route.fulfill({ json: { ...nova, images: [image] } }));
  await page.route('**/api/products/progetto-nova/size-variants', route => route.fulfill({ json: { product: { ...nova, variants: [glossySameSize] }, available_sizes: product.available_sizes } }));
  await page.goto('/tiles/quotation');
  await page.getByRole('button', { name: 'Select a product', exact: true }).first().click();
  await expect(page.getByTestId('tiles-picker-card-progetto-glossy')).toContainText('1200X1800 · Glossy');
  await page.getByRole('button', { name: 'Add DELICATO GREY · Nova · 800X1600', exact: true }).click();
  await expect(finish(page)).toContainText('Nova');
  await expect(page.locator('[data-testid="tiles-size-0"], [data-testid="mobile-size-0"]')).toContainText('800X1600');
  await expect(rate(page)).toHaveValue('195');
  await expect(page.locator('[data-testid="tiles-total-0"], [data-testid="mobile-total-0"]')).toHaveValue('5372.25');
});

test('critical selection saves the chosen finish on the exact line before export', async ({ page }) => {
  await fixtures(page);
  await page.route('**/api/products/finish-glossy', route => route.fulfill({ json: glossy }));
  let document = {
    id: 'finish-selection', doc_type: 'tiles_selection', floor_id: 'ground-floor', status: 'draft',
    customer_id: 'customer', customer_name: 'Finish test customer', address_snapshot: '12 Ring Road',
    updated_at: '2026-11-01T01:00:00Z',
    items: [{ id: 'tile-line', product_id: matt.id, sku: matt.sku, name: matt.name, finish: matt.finish,
      image, size: matt.size, unit_price: 160, rate_box: 160, qty: 1, quantity_unit: 'Pieces', price_basis: 'piece' }],
  };
  await page.route(/\/api\/quotations\/finish-selection(?:\?.*)?$/, async route => {
    if (route.request().method() === 'PATCH') {
      const { items } = route.request().postDataJSON();
      expect(items[0]).toMatchObject({ id: 'tile-line', product_id: glossy.id, sku: glossy.sku, finish: 'Glossy' });
      document = { ...document, items, updated_at: '2026-11-01T01:00:01Z' };
    }
    await route.fulfill({ json: document });
  });
  await page.goto('/tiles/selection?id=finish-selection');
  await expect(finish(page)).toContainText('Matt');
  await finish(page).click();
  await page.getByRole('button', { name: 'Glossy', exact: true }).click();
  await expect.poll(() => document.items[0].finish).toBe('Glossy');
  await page.reload();
  await expect(finish(page)).toContainText('Glossy');

  await page.route('**/api/quotations/finish-selection/pdf', route => {
    expect(document.items[0]).toMatchObject({ sku: glossy.sku, finish: 'Glossy' });
    return route.fulfill({ contentType: 'application/pdf', body: '%PDF-1.4 mock document' });
  });
  const exported = page.waitForResponse(response => response.url().endsWith('/finish-selection/pdf'));
  await exportDocument(page, 'pdf');
  expect((await exported).ok()).toBe(true);
});
