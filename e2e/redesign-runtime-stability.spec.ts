import { expect, test, type Page } from '@playwright/test';
import { mockSession } from './audit-fixtures';
import { captureRuntimeHealth } from './runtime-health';

const STOCK_PAGE_SIZE = 50;

const stock = (index: number) => ({ id: `stable-stock-${index}`, product_id: `product-${index}`,
  sku: `STABLE-${index}`, name: `Warehouse fitting ${index}`, brand_name: 'Duravit',
  qty_received: index === 0 ? 0 : 2, available_qty: index === 0 ? 0 : 2,
  transferable_qty: index === 0 ? 0 : 2, quantity_missing: index === 0,
  unit_price: index % 2 ? 2500 : null, stock_value: index % 2 ? 5000 : null,
  image: null, price_variants: [], allocations: [], customer_transfers: [] });

async function fixtures(page: Page) {
  await mockSession(page, '/quotations', false, { seedStorageOnce: true });
  await page.route('**/api/categories**', route => route.fulfill({ json: [] }));
  await page.route('**/api/brands**', route => route.fulfill({ json: [] }));
  await page.route('**/api/products/families?**', route => route.fulfill({ json: { total: 0, items: [] } }));
  await page.route('**/api/quotations?**', route => route.fulfill({ json: [] }));
  await page.route('**/api/quotations/recent?**', route => route.fulfill({ json: [] }));
  await page.route('**/api/godown-stock?**', route => {
    const query = new URL(route.request().url()).searchParams;
    const matching = Array.from({ length: 1015 }, (_, index) => stock(index)).filter(lot => `${lot.sku} ${lot.name}`.toLowerCase().includes((query.get('q') || '').toLowerCase()));
    const offset = Number(query.get('offset') || 0), limit = Number(query.get('limit') || STOCK_PAGE_SIZE);
    expect(limit).toBe(STOCK_PAGE_SIZE);
    return route.fulfill({ json: { lots: matching.slice(offset, offset + limit).map(lot => ({ ...lot, history_loaded: false })), brands: [],
      total_available_qty: 2028, total_stock_value: 2535000, unpriced_lot_count: 508, total_lots: matching.length,
      available_lot_count: matching.filter(lot => !lot.quantity_missing).length, unknown_quantity_count: matching.filter(lot => lot.quantity_missing).length,
      zero_lot_count: 0, next_offset: offset + limit < matching.length ? offset + limit : null } });
  });
}

async function navigate(page: Page, label: string) {
  if (page.viewportSize()!.width < 768) {
    // A hard recovery mounts the phone navigation after session/floor reads.
    // Wait for its complete bar before deciding whether this link is overflow.
    await expect(page.getByTestId('bottom-nav-more')).toBeVisible();
    if (!(await page.getByRole('link', { name: label, exact: true }).isVisible())) {
      await page.getByRole('button', { name: 'More', exact: true }).click();
    }
  }
  await page.getByRole('link', { name: label, exact: true }).click();
}

// Historical imports are full documents, not empty drafts. Exercise the same
// list -> customer quotation -> editor path as the production report, with
// decimal quantities, absent MRPs and a collapsed room preserved by restoration.
for (const outcome of ['won', 'lost'] as const) {
  test(`critical populated imported ${outcome} customer opens from the list and edits without losing stock navigation`, async ({ page }) => {
    const health = captureRuntimeHealth(page);
    await fixtures(page);
    const doc = {
      id: `import-${outcome}`, number: `Q-IMPORT-${outcome}`, floor_id: 'first-floor',
      customer_id: `customer-${outcome}`, customer_name: 'Imported customer', customer_outcome: outcome,
      status: 'draft', created_by_name: 'Audit Owner', created_at: '2026-09-19T10:00:00Z',
      updated_at: '2026-09-19T10:00:00Z', project_discount_pct: 0, category_discounts: {},
      subtotal: 15000, discount_total: 0, grand_total: 15000, revision_count: 0,
      rooms: ['Bath 1', 'Bath 2'], collapsed_rooms: ['Bath 2'],
      items: Array.from({ length: 40 }, (_, index) => ({
        id: `import-line-${index}`, product_id: `product-${index}`, sku: `IMPORT-${index}`,
        name: `Imported fitting ${index}`, room: index < 20 ? 'Bath 1' : 'Bath 2',
        qty: 1.5, unit_price: index === 1 ? 0 : 250, mrp: null, discount_pct: null,
        category_id: null, finish: null, image: null, description: 'Imported workbook description',
      })),
    };
    await page.route('**/api/quotations?**', route => route.fulfill({ json: new URL(route.request().url()).searchParams.get('view') === outcome ? [doc] : [] }));
    await page.route(`**/api/quotations/${doc.id}?**`, route => route.fulfill({ json: doc }));
    await page.route(`**/api/quotations/${doc.id}/breakdown`, route => route.fulfill({ json: {
      lines: [], totals: { subtotal: doc.subtotal, discount_total: 0, grand_total: doc.grand_total }, project_discount_pct: 0, category_discounts: {},
    } }));
    await page.route(`**/api/activity/quotation/${doc.id}`, route => route.fulfill({ json: [] }));
    await page.route(`**/api/purchase-orders?quotation_id=${doc.id}`, route => route.fulfill({ json: [] }));
    await page.goto('/quotations');
    await page.getByTestId(`quotations-${outcome}-toggle`).click();
    await page.getByTestId(`quotation-${doc.id}`).click();
    await expect(page.getByTestId('quotation-customer-outcome')).toContainText(`${outcome === 'won' ? 'Won' : 'Lost'} Customer recorded`);
    await expect(page.getByText('Imported fitting 0', { exact: true })).toBeVisible();
    await page.getByTestId('edit-quotation').click();
    await expect(page.getByTestId('quotation-workspace')).toBeVisible();
    const expand = page.getByTestId('expand-quotation-workspace');
    if (await expand.isVisible()) await expand.click();
    const quotationTab = page.getByTestId('builder-tab-quotation');
    if (await quotationTab.isVisible()) await quotationTab.click();
    await expect(page.getByTestId('qty-import-line-0')).toHaveValue('1.5');
    await expect(page.getByTestId('builder-customer-outcome')).toContainText(`${outcome === 'won' ? 'Won' : 'Lost'} Customer recorded`);
    await health.assertHealthy();
    await page.goBack();
    await expect(page.getByTestId('edit-quotation')).toBeVisible();
    await navigate(page, 'Godown stock');
    await expect(page.getByTestId(`godown-lot-stable-stock-${STOCK_PAGE_SIZE - 1}`)).toBeVisible();
    await expect(page.getByTestId(`godown-lot-stable-stock-${STOCK_PAGE_SIZE}`)).toHaveCount(0);
    await expect(page.getByTestId('login-submit')).toHaveCount(0);
    await health.assertHealthy();
  });
}

test('critical opening new quotation and full warehouse repeatedly keeps navigation and session healthy', async ({ page }) => {
  const health = captureRuntimeHealth(page);
  await fixtures(page);
  await page.goto('/quotations');
  for (let pass = 0; pass < 2; pass++) {
    await page.getByTestId('new-quotation-btn').click();
    await expect(page.getByTestId('quotation-workspace')).toBeVisible();
    await health.assertHealthy();
    await page.goBack();
    await expect(page.getByTestId('new-quotation-btn')).toBeVisible();
    await navigate(page, 'Godown stock');
    await expect(page.getByTestId('godown-lot-stable-stock-0')).toContainText('Quantity not recorded');
    await expect(page.getByTestId(`godown-lot-stable-stock-${STOCK_PAGE_SIZE}`)).toHaveCount(0);
    await page.getByRole('textbox', { name: 'Search godown stock', exact: true }).fill('STABLE-1014');
    await expect(page.getByTestId('godown-lot-stable-stock-1014')).toBeVisible();
    if (page.viewportSize()!.width < 768) await expect(page.getByTestId('bottom-nav-more')).toBeHidden();
    await page.getByRole('textbox', { name: 'Search godown stock', exact: true }).blur();
    await health.assertHealthy();
    await navigate(page, 'Customers');
    await expect(page.getByText('No customers yet', { exact: true })).toBeVisible();
    await navigate(page, 'Quotations');
    await expect(page.getByTestId('new-quotation-btn')).toBeVisible();
  }
  await page.reload();
  await expect(page.getByTestId('new-quotation-btn')).toBeVisible();
  await expect(page.getByTestId('login-submit')).toHaveCount(0);
  await health.assertHealthy();
});

// An API mock deliberately violates the React child contract. This executes a
// real render failure, proving that the error cannot destroy authentication or
// the surrounding navigator; merely checking a fallback component is weaker.
for (const recovery of ['retry', 'navigate'] as const) {
  test(`critical page render failure preserves the shell and signed-in ${recovery} recovery`, async ({ page }) => {
    const health = captureRuntimeHealth(page, { expectedErrors: [/Objects are not valid as a React child|Minified React error #31|The above error occurred|An error occurred in the .* component/i] });
    await fixtures(page);
    let fail = true;
    await page.route('**/api/godown-stock?**', route => route.fulfill({ json: {
      lots: [{ ...stock(1), name: fail ? { invalid_render_fixture: true } : 'Recovered warehouse fitting' }],
      brands: [], total_available_qty: 2, total_stock_value: 5000, unpriced_lot_count: 0,
    } }));
    await page.goto('/godown-stock');
    await expect(page.getByTestId('route-error-boundary')).toContainText("This page couldn't open");
    await expect(page.getByTestId(page.viewportSize()!.width < 768 ? 'bottom-nav-more' : 'nav-customers')).toBeVisible();
    await expect(page.getByTestId('login-submit')).toHaveCount(0);
    fail = false;
    if (recovery === 'retry') {
      await page.getByRole('button', { name: 'Try opening this page again', exact: true }).click();
      await expect(page.getByTestId('godown-lot-stable-stock-1')).toContainText('Recovered warehouse fitting');
    } else {
      await navigate(page, 'Customers');
      await expect(page.getByText('No customers yet', { exact: true })).toBeVisible();
      await navigate(page, 'Godown stock');
      await expect(page.getByTestId('godown-lot-stable-stock-1')).toContainText('Recovered warehouse fitting');
    }
    await expect(page.getByTestId('login-submit')).toHaveCount(0);
    await health.assertHealthy();
  });
}

test('critical a failed quotation module offers reload and retains the signed-in destination', async ({ page }) => {
  const health = captureRuntimeHealth(page, { expectedErrors: [/Loading module .* failed|AsyncRequireError|The above error occurred|An error occurred in the .* component/i, /^Asset request failed: \/_expo\/static\/js\/web\/QuotationBuilder-.* 404$/] });
  await fixtures(page);
  let block = true;
  let failures = 0;
  await page.route('**/QuotationBuilder-*.js', route => {
    if (!block) return route.continue();
    failures++;
    return route.fulfill({ status: 404, contentType: 'application/javascript', body: '' });
  });
  await page.goto('/quotations');
  await page.getByTestId('new-quotation-btn').click();
  await expect(page.getByTestId('route-error-boundary')).toContainText('The app files for this page could not be downloaded.');
  expect(failures).toBeGreaterThan(0);
  await expect(page.getByTestId('login-submit')).toHaveCount(0);
  // Phone quotation editing deliberately hides the general navigation bar.
  await expect(page.getByRole('button', { name: 'Open workspace home', exact: true })).toBeVisible();
  block = false;
  await page.getByRole('button', { name: 'Reload app', exact: true }).click();
  await expect(page.getByTestId('quotation-workspace')).toBeVisible();
  await expect(page).toHaveURL(/\/quotations\/new/);
  await expect(page.getByTestId('login-submit')).toHaveCount(0);
  await health.assertHealthy();
});

// A module-level React.lazy keeps its rejected promise after ordinary SPA
// navigation. Open home must leave that module graph, so opening the same
// quotation after a transient download failure can succeed without signing in.
test('critical opening home after a failed module clears the rejected import before returning', async ({ page }) => {
  const health = captureRuntimeHealth(page, { expectedErrors: [/Loading module .* failed|AsyncRequireError|The above error occurred|An error occurred in the .* component/i, /^Asset request failed: \/_expo\/static\/js\/web\/QuotationBuilder-.* 404$/] });
  await fixtures(page);
  let block = true;
  let documents = 0;
  page.on('request', request => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents++;
  });
  await page.route('**/QuotationBuilder-*.js', route => block
    ? route.fulfill({ status: 404, contentType: 'application/javascript', body: '' })
    : route.continue());
  await page.goto('/quotations');
  await page.getByTestId('new-quotation-btn').click();
  await expect(page.getByTestId('route-error-boundary')).toBeVisible();
  block = false;
  const before = documents;
  await page.getByRole('button', { name: 'Open workspace home', exact: true }).click();
  await expect(page.getByTestId('route-error-boundary')).toHaveCount(0);
  await navigate(page, 'Quotations');
  await page.getByTestId('new-quotation-btn').click();
  await expect(page.getByTestId('quotation-workspace')).toBeVisible();
  await expect(page.getByTestId('login-submit')).toHaveCount(0);
  expect(documents).toBe(before + 1);
  await health.assertHealthy();
});

for (const [label, destination] of [['projects', '/kitchen/projects'], ['stage queue', '/kitchen/stages/lead']] as const) {
  test(`critical a failed Kitchen ${label} module reloads into the same signed-in queue`, async ({ page }) => {
    const health = captureRuntimeHealth(page, { expectedErrors: [/Loading module .* failed|AsyncRequireError|The above error occurred|An error occurred in the .* component/i, /^Asset request failed: \/_expo\/static\/js\/web\/KitchenWorkspace-.* 404$/] });
    await mockSession(page, destination, false, { seedStorageOnce: true, floorId: 'second-floor' });
    const reads: { path: string; stage: string | null; floor?: string }[] = [];
    await page.route('**/api/kitchen-projects**', route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === '/api/kitchen-projects/crm/reminders/pending') {
        expect(request.headers()['x-floor-id']).toBe('second-floor');
        return route.fulfill({ json: { pending: 0 } });
      }
      reads.push({ path: url.pathname, stage: url.searchParams.get('stage'), floor: request.headers()['x-floor-id'] });
      if (url.pathname.endsWith('/configuration')) return route.fulfill({ json: { version: 1, decision_contract: '2026-10-20', department_manager_user_ids: [] } });
      return route.fulfill({ json: { rows: [{ id: 'lazy-recovered', reference: 'KIT-LAZY', project_reference: 'KIT-LAZY', customer_id: 'lazy-customer',
        customer: { id: 'lazy-customer', name: 'Recovered Kitchen customer', phone: '9900000001' },
        version: 1, stage: 'lead', status: 'New', lead: { status: 'New' }, assignments: {}, permissions: { can_update: true } }], total: 1, page: 1, limit: 25 } });
    });
    let block = true;
    let failures = 0;
    await page.route('**/KitchenWorkspace-*.js', route => {
      if (!block) return route.continue();
      failures++;
      return route.fulfill({ status: 404, contentType: 'application/javascript', body: '' });
    });
    await page.goto(destination);
    await expect(page.getByTestId('route-error-boundary')).toContainText('The app files for this page could not be downloaded.');
    expect(failures).toBeGreaterThan(0);
    expect(reads).toEqual([]);
    await expect(page.getByTestId('login-submit')).toHaveCount(0);
    await expect(page.getByTestId(page.viewportSize()!.width < 768 ? 'bottom-nav-notebook-workspace' : 'nav-kitchen-dashboard')).toBeVisible();
    block = false;
    await page.getByRole('button', { name: 'Reload app', exact: true }).click();
    await expect(page.getByText('Recovered Kitchen customer', { exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'View Details for Recovered Kitchen customer, KIT-LAZY' })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`${destination}$`));
    await expect(page.getByTestId('login-submit')).toHaveCount(0);
    const listReads = reads.filter(read => read.path === '/api/kitchen-projects/crm/projects');
    expect(listReads).toHaveLength(1);
    expect(listReads[0].floor).toBe('second-floor');
    expect(listReads[0].stage).toBe(label === 'stage queue' ? 'lead' : null);
    await health.assertHealthy();
  });
}
