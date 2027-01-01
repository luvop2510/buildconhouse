import { referrerCode } from '../src/utils/referrer';
import { expect, test, type Page } from '@playwright/test';
import { mockSession } from './audit-fixtures';

const references = [
  { id: 'architect-directory-id', type: 'architect', name: 'Existing Architect', company: 'Existing Architecture Studio' },
  { id: 'interior-directory-id', type: 'interior_designer', name: 'Existing Interior Designer', company: 'Existing Interior Studio' },
];
const customer = { id: 'reference-customer', name: 'Reference Buyer', phone: '9999999999', address: 'Synthetic project address' };

async function fixture(page: Page, tiles: boolean, newSanitaryDraft = false) {
  const path = newSanitaryDraft ? '/quotations/new?productId=draft-product'
    : tiles ? '/tiles/quotation?id=reference-document' : '/quotations/new?quotationId=reference-document';
  const floor = tiles ? 'ground-floor' : 'first-floor';
  await mockSession(page, path, false);
  await page.route('**/api/categories**', route => route.fulfill({ json: [] }));
  await page.route('**/api/brands**', route => route.fulfill({ json: [] }));
  await page.route('**/api/products/families?**', route => route.fulfill({ json: { total: 0, items: [] } }));
  await page.route('**/api/products?**', route => route.fulfill({ json: { total: 0, items: [] } }));
  await page.route('**/api/customers**', route => route.fulfill({ json: [customer] }));
  await page.route('**/api/referrers**', route => {
    expect(route.request().method(), 'Existing references are selected without creating new contacts').toBe('GET');
    expect(new URL(route.request().url()).searchParams.has('type')).toBe(false);
    expect(route.request().headers()['x-floor-id']).toBe(floor);
    return route.fulfill({ json: references });
  });
  await page.route('**/api/quotations/recent?**', route => route.fulfill({ json: [] }));
  let document: Record<string, any> = {
    id: 'reference-document', number: 'Q-REFERENCE', doc_type: tiles ? 'tiles_quotation' : 'standard', floor_id: floor,
    status: 'draft', customer_id: customer.id, customer_name: customer.name, phone_snapshot: customer.phone,
    address_snapshot: customer.address, items: [], rooms: ['Bathroom'], subtotal: 0, grand_total: 0,
    created_at: '2026-10-26T00:00:00Z', updated_at: '2026-10-26T00:00:00Z', purchase_completion_status: 'active',
  };
  const saved: Record<string, unknown>[] = [];
  let reads = 0;
  if (newSanitaryDraft) {
    await page.route('**/api/products/draft-product', route => route.fulfill({ json: {
      id: 'draft-product', sku: 'DRAFT-1', name: 'Draft product', price: 100, mrp: 100, stock: 1,
      brand_id: 'draft-brand', category_id: 'draft-category', images: [], variants: [],
    } }));
    await page.route('**/api/quotations', route => {
      expect(route.request().method()).toBe('POST');
      expect(route.request().headers()['x-floor-id']).toBe(floor);
      const payload = route.request().postDataJSON();
      saved.push(payload);
      document = { ...document, ...payload };
      return route.fulfill({ json: document });
    });
  }
  await page.route(/\/api\/quotations\/reference-document(?:\?.*)?$/, route => {
    expect(route.request().headers()['x-floor-id']).toBe(floor);
    if (route.request().method() === 'GET') { reads++; return route.fulfill({ json: document }); }
    expect(route.request().method()).toBe('PATCH');
    const payload = route.request().postDataJSON();
    saved.push(payload);
    const reference = references.find(row => row.id === payload.referrer_id);
    document = { ...document, ...payload, ...(reference ? { referrer_name: reference.name, referrer_company: reference.company } : {}), updated_at: new Date().toISOString() };
    return route.fulfill({ json: document });
  });
  await page.goto(path);
  return { path, saved, reads: () => reads };
}

async function sanitaryDetails(page: Page) {
  await expect(page.getByTestId('quotation-workspace')).toBeVisible();
  const expand = page.getByTestId('expand-quotation-workspace');
  if (await expand.isVisible()) await expand.click();
  const review = page.getByTestId('mobile-review-quotation');
  if (await review.isVisible()) await review.click();
  const quotationTab = page.getByRole('tab', { name: /Quotation/ });
  if (await quotationTab.isVisible()) await quotationTab.click();
  await expect(page.getByTestId('quotation-details-toggle')).toBeVisible();
  if (!await page.getByTestId('compact-hdr-referrer').isVisible()) await page.getByTestId('quotation-details-toggle').click();
  await expect(page.getByTestId('compact-hdr-referrer')).toBeVisible();
}

async function tilesDetails(page: Page) {
  await expect(page.locator('[data-testid="tiles-customer-name"], [data-testid="mobile-customer-name"]')).toHaveValue(customer.name);
  const control = page.getByRole('button', { name: 'Architect / interior designer', exact: true });
  if (!await control.isVisible()) await page.getByRole('button', { name: 'Document details', exact: true }).click();
  await expect(control).toBeVisible();
}

test('sanitary quotation draft associates the chosen existing profile from another floor', async ({ page }) => {
  const state = await fixture(page, false, true);
  const source = { id: 'ground-contact', floor_id: 'ground-floor', name: 'Confirmed Ground contact', phone: '9888801234' };
  await page.route('**/api/customer-search/candidates?**', route => route.fulfill({ json: [source] }));
  const requests: Record<string, unknown>[] = [];
  await page.route('**/api/customers', route => {
    if (route.request().method() === 'GET') return route.fallback();
    expect(route.request().method()).toBe('POST');
    expect(route.request().headers()['x-floor-id']).toBe('first-floor');
    requests.push(route.request().postDataJSON());
    return route.fulfill({ json: { ...source, id: 'linked-sanitary-contact', floor_id: 'first-floor' } });
  });
  await sanitaryDetails(page);
  await page.getByTestId('compact-hdr-customer').click();
  await page.getByTestId('open-create-customer').click();
  await page.getByTestId('new-cust-name').fill('Shared contact');
  await page.getByTestId('new-cust-phone').fill(source.phone);
  await page.getByTestId('save-new-customer').click();
  const picker = page.getByRole('dialog', { name: 'Check for an existing customer' });
  await expect(picker).toBeVisible();
  expect(requests).toHaveLength(0);
  expect(state.saved).toHaveLength(0);
  await picker.getByRole('button', { name: 'Use Confirmed Ground contact', exact: true }).click();
  await expect(page.getByTestId('compact-hdr-customer')).toContainText('Confirmed Ground contact');
  await expect.poll(() => state.saved[0]).toMatchObject({
    customer_id: 'linked-sanitary-contact',
    items: [expect.objectContaining({ product_id: 'draft-product' })],
  });
  expect(requests).toEqual([expect.objectContaining({ identity_source_customer_id: source.id, identity_source_floor_id: source.floor_id })]);
});

test('critical sanitary quotation selects both existing reference types from All and restores saved identity', async ({ page }) => {
  const state = await fixture(page, false);
  for (const reference of references) {
    await sanitaryDetails(page);
    await page.getByTestId('compact-hdr-referrer').click();
    const sheet = page.getByTestId('referrer-switcher-sheet');
    await expect(sheet.getByRole('button', { name: 'All references', exact: true })).toBeVisible();
    await expect(sheet.getByTestId('referrer-row-architect-directory-id')).toBeVisible();
    await expect(sheet.getByTestId('referrer-row-interior-directory-id')).toBeVisible();
    await sheet.getByTestId('referrer-search').fill(reference.company);
    await expect(sheet.getByTestId(`referrer-row-${reference.id}`)).toBeVisible();
    const code = referrerCode(reference.id, reference.type, reference.name);
    await sheet.getByTestId('referrer-search').fill(code);
    await sheet.getByTestId(`referrer-row-${reference.id}`).click();
    await expect(sheet).toBeHidden();
    await expect.poll(() => state.saved.some(payload => payload.referrer_id === reference.id && payload.referrer_type === reference.type)).toBe(true);
    await expect(page.getByTestId('compact-hdr-referrer')).toContainText(reference.name);
    await expect(page.getByTestId('save-status')).toContainText('Saved');
    await expect.poll(() => page.evaluate(() => localStorage.getItem('forge.builder.draft.v1.audit-owner.first-floor'))).toBeNull();
    const previousReads = state.reads();
    await page.reload();
    await sanitaryDetails(page);
    await expect.poll(state.reads).toBeGreaterThan(previousReads);
    await expect(page.getByTestId('compact-hdr-referrer')).toContainText(reference.name);
  }
});

test('critical tile quotation selects both existing reference types from All and restores autosaved identity', async ({ page }) => {
  const state = await fixture(page, true);
  for (const reference of references) {
    await tilesDetails(page);
    await page.getByRole('button', { name: 'Architect / interior designer', exact: true }).click();
    const sheet = page.getByTestId('customer-referrer-sheet');
    await expect(sheet.getByRole('button', { name: 'All references', exact: true })).toBeVisible();
    await expect(sheet.getByRole('button', { name: references[0].name, exact: true })).toBeVisible();
    await expect(sheet.getByRole('button', { name: references[1].name, exact: true })).toBeVisible();
    await sheet.getByLabel('Search references', { exact: true }).fill(reference.company);
    await expect(sheet.getByRole('button', { name: reference.name, exact: true })).toBeVisible();
    const code = referrerCode(reference.id, reference.type, reference.name);
    await sheet.getByLabel('Search references', { exact: true }).fill(code);
    await sheet.getByRole('button', { name: reference.name, exact: true }).click();
    await expect(sheet).toBeHidden();
    await expect.poll(() => state.saved.some(payload => payload.referrer_id === reference.id && payload.referrer_type === reference.type)).toBe(true);
    const previousReads = state.reads();
    await page.reload();
    await tilesDetails(page);
    await expect.poll(state.reads).toBeGreaterThan(previousReads);
    await expect(page.getByRole('button', { name: 'Architect / interior designer', exact: true })).toContainText(reference.name);
  }
});

test('critical sanitary quotation creates a name-only profile and edits it without reassigning the quotation', async ({ page }) => {
  const state = await fixture(page, false);
  let profile: Record<string, unknown> | undefined;
  await page.route('**/api/referrers**', route => {
    const request = route.request();
    if (request.method() === 'GET') return route.fulfill({ json: profile ? [profile] : [] });
    const body = request.postDataJSON();
    if (request.method() === 'POST') {
      expect(body).toEqual({ name: 'Name Only Studio', type: 'interior_designer' });
      profile = { ...body, id: 'new-studio', updated_at: 'v1', shared_across_floors: true };
    } else {
      expect(request.method()).toBe('PUT');
      expect(new URL(request.url()).pathname).toBe('/api/referrers/new-studio');
      expect(body).toMatchObject({ name: 'Corrected Studio', updated_at: 'v1' });
      profile = { ...profile, ...body, updated_at: 'v2' };
    }
    return route.fulfill({ json: profile });
  });
  await sanitaryDetails(page);
  const trigger = page.getByTestId('compact-hdr-referrer');
  await trigger.click();
  await page.getByTestId('referrer-tab-interior_designer').click();
  await page.getByTestId('referrer-add-new').click();
  await page.getByTestId('new-referrer-name').fill('Name Only Studio');
  await page.getByTestId('save-new-referrer').click();
  await expect(trigger).toContainText('Name Only Studio');
  await expect.poll(() => state.saved.filter(payload => payload.referrer_id === 'new-studio').length).toBe(1);
  await trigger.click();
  await page.getByRole('button', { name: 'Edit details for Name Only Studio', exact: true }).click();
  const editor = page.getByTestId('reference-editor');
  await editor.getByTestId('reference-name').fill('Corrected Studio');
  await editor.getByRole('button', { name: 'Save reference', exact: true }).click();
  const sheet = page.getByTestId('referrer-switcher-sheet');
  await expect(sheet.getByTestId('referrer-row-new-studio')).toContainText('Corrected Studio');
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(trigger).toContainText('Corrected Studio');
  expect(state.saved.filter(payload => payload.referrer_id === 'new-studio')).toHaveLength(1);
});
