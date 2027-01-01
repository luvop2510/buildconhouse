import { expect, test } from '@playwright/test';
import { mockSession } from './audit-fixtures';

test('critical Grohe finishes update exact details and add only the required accessory', async ({ page, baseURL }) => {
  await mockSession(page, '/quotations/new', false, { floorId: 'first-floor' });
  const photo = (sku: string) => new URL(`/must-buy-photo/${sku}.svg`, baseURL).href;
  await page.route('**/must-buy-photo/*.svg', route => route.fulfill({
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="grey"/></svg>',
  }));
  const accessory = (id: string, name: string, price: number) => ({
    product_id: id, sku: id, name, unit_price: price, mrp: price, qty: 1, image: photo(id), category_id: 'parts',
  });
  const fixed = accessory('BODY-1', 'Standard body', 100);
  const alternatives = [fixed, accessory('BODY-2', 'Deep body', 250)];
  const covers = [accessory('PLATE-1', 'Standard cover plate', 70), accessory('PLATE-2', 'Wide cover plate', 75)];
  const chrome = {
    id: 'chrome', sku: 'CHROME-123', name: 'Wall mixer', series: 'Essence',
    stock: 7, price: 1000, mrp: 1000, finish: 'Chrome', image: photo('chrome'),
    concealed_part_options: [fixed],
  };
  const graphite = {
    ...chrome, id: 'graphite', sku: 'GRAPHITE-123', price: 1600, mrp: 1600,
    stock: 0, finish: 'Hard Graphite Matte', image: photo('graphite'),
    specs: { availability: 'Coming Soon' },
    must_buy_groups: [
      { label: 'Concealed body', skus: alternatives.map(part => part.sku), options: alternatives, unresolved: [] },
      { label: 'Cover plate', skus: covers.map(part => part.sku), options: covers, unresolved: [] },
    ],
  };
  const categories = [{ id: 'mixers', name: 'Mixers' }, { id: 'parts', name: 'Parts' }];
  const family = {
    family_key: 'mixer-family', family_name: chrome.name, brand_id: 'grohe', category_id: 'mixers',
    floor_id: 'first-floor', sample_product_id: chrome.id, sample_image: chrome.image,
    min_price: chrome.price, max_price: graphite.price, variants: [chrome, graphite],
  };
  let items: { id: string; sku: string; qty: number; unit_price: number; image: string; finish: string; included_for_line_id?: string }[] = [];
  let updatedAt = new Date().toISOString();
  await page.route('**/api/brands**', route => route.fulfill({ json: [{ id: 'grohe', name: 'Grohe' }] }));
  await page.route('**/api/categories**', route => route.fulfill({ json: categories }));
  await page.route('**/api/customers**', route => route.fulfill({ json: [{ id: 'buyer', name: 'Fixture Buyer' }] }));
  await page.route('**/api/quotations/recent?**', route => route.fulfill({ json: [] }));
  await page.route('**/api/products/families?**', route => route.fulfill({ json: { items: [family], total: 1 } }));
  await page.route(/\/api\/products\/[^/]+\/(alternates|complete-the-set)/, route => route.fulfill({ json: { items: [] } }));
  await page.route(/\/api\/products\/(chrome|graphite)(\?.*)?$/, route => route.fulfill({ json: { catalog_entries: [] } }));
  await page.route(/\/api\/quotations\/accessory-fixture(\?.*)?$/, route => {
    if (route.request().method() === 'PATCH') {
      items = route.request().postDataJSON().items;
      updatedAt = new Date().toISOString();
    }
    return route.fulfill({ json: {
      id: 'accessory-fixture', number: 'Q-ACCESSORY', customer_id: 'buyer', customer_name: 'Fixture Buyer',
      floor_id: 'first-floor', status: 'draft', rooms: ['Bathroom'], items, updated_at: updatedAt,
    } });
  });

  await page.goto('/quotations/new?quotationId=accessory-fixture');
  await expect(page.getByTestId('quotation-workspace')).toBeVisible();
  const expand = page.getByTestId('expand-quotation-workspace');
  if (await expand.isVisible()) await expand.click();
  const addProducts = page.getByTestId('mobile-add-first');
  if (await addProducts.isVisible()) await addProducts.click();
  const productPicker = page.getByRole('dialog', { name: 'Add products', exact: true });
  const card = (await productPicker.isVisible() ? productPicker : page).getByTestId('product-card-CHROME-123');
  await expect(card.locator('img').first()).toHaveAttribute('src', chrome.image);
  await card.getByTestId('add-CHROME-123').click();
  await expect.poll(() => items.map(({ sku }) => sku)).toEqual([chrome.sku, fixed.sku]);
  await card.getByRole('button', { name: 'View Wall mixer', exact: true }).click();
  const chromeFinish = page.getByTestId('pm-variant-CHROME-123');
  await expect(chromeFinish).toHaveAccessibleName(/Chrome, selected/);
  await expect(page.getByText('Series · Essence', { exact: true })).toBeVisible();
  await expect(page.getByText('Category · Mixers', { exact: true })).toBeVisible();
  await page.getByTestId('pm-price-input').fill('1100');
  const graphiteFinish = page.getByTestId('pm-variant-GRAPHITE-123');
  await graphiteFinish.click();
  await expect(graphiteFinish).toHaveAccessibleName(/Hard Graphite Matte, selected/);
  await expect(page.getByTestId('pm-price-input')).toHaveValue('');
  await expect(page.getByTestId('pm-price-input')).toHaveAttribute('placeholder', '1600');
  await expect(page.getByText('Coming Soon', { exact: true }).filter({ visible: true })).toBeVisible();
  await page.getByTestId('pm-add-close').click();
  const choices = page.getByTestId('must-buy-accessory-sheet');
  await expect(choices.getByTestId('must-buy-option-BODY-1')).toContainText('Standard body');
  await expect(choices.getByTestId('must-buy-option-BODY-2')).toContainText('₹250.00');
  await expect(choices.getByTestId('must-buy-option-BODY-2').locator('img')).toHaveAttribute('src', alternatives[1].image);
  await choices.getByTestId('must-buy-option-BODY-2').click();
  await expect(choices.getByText('Cover plate', { exact: true })).toBeVisible();
  await choices.getByTestId('must-buy-accessory-sheet-close').click();
  await expect(choices).toBeHidden();
  expect(items).toHaveLength(2);
  await expect(graphiteFinish).toHaveAccessibleName(/Hard Graphite Matte, selected/);
  await page.getByTestId('pm-add-close').click();
  await choices.getByTestId('must-buy-option-BODY-2').click();
  await choices.getByTestId('must-buy-option-PLATE-2').click();
  await expect(choices).toBeHidden();
  await expect.poll(() => items.map(({ sku }) => sku)).toEqual([chrome.sku, fixed.sku, graphite.sku, 'BODY-2', 'PLATE-2']);
  expect(items[3]).toMatchObject({ unit_price: 250, qty: 1, included_for_line_id: items[2].id });
  expect(items[4]).toMatchObject({ unit_price: 75, qty: 1, included_for_line_id: items[2].id });
  expect(items[2]).toMatchObject({ image: graphite.image, finish: graphite.finish, unit_price: 1600 });
  expect(items.reduce((total, line) => total + line.unit_price * line.qty, 0)).toBe(3025);
});
