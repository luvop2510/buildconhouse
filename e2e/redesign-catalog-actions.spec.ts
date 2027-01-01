import { expect, test } from '@playwright/test';
import { mockSession } from './audit-fixtures';

test('critical category deletion shows the server conflict and refreshes after retry', async ({ page }) => {
  await mockSession(page, '/catalog', false, { floorId: 'first-floor' });
  let deleted = false;
  let attempts = 0;
  await page.route('**/api/brands**', route => route.fulfill({ json: [] }));
  await page.route('**/api/categories**', route => {
    if (route.request().method() === 'DELETE') {
      expect(new URL(route.request().url()).pathname).toBe('/api/categories/custom-category');
      expect(route.request().headers()['x-floor-id']).toBe('first-floor');
      attempts++;
      if (attempts === 1) return route.fulfill({ status: 409, json: { detail: 'Remove the active subcategories first.' } });
      deleted = true;
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ json: deleted ? [] : [{ id: 'custom-category', name: 'Custom category' }] });
  });
  await page.route('**/api/catalog/facets**', route => route.fulfill({ json: {} }));
  await page.route('**/api/catalog/hierarchy**', route => route.fulfill({ json: { tree: [] } }));
  await page.route('**/api/products/families**', route => route.fulfill({ json: { items: [], total: 0 } }));
  await page.goto('/catalog');
  await page.getByTestId('open-delete-category').click();
  await page.getByTestId('manage-delete-category-custom-category').click();
  expect(attempts).toBe(0);
  const confirmation = page.getByTestId('confirm-delete-category');
  await expect(confirmation).toContainText('Sanitary Floor');
  const confirm = page.getByTestId('confirm-delete-category-confirm');
  await confirm.click();
  await expect(confirmation.getByRole('alert')).toHaveText('Remove the active subcategories first.');
  expect(deleted).toBe(false);
  await confirm.click();
  await expect.poll(() => deleted).toBe(true);
  await expect(page.getByTestId('manage-delete-category-custom-category')).toHaveCount(0);
});

test('critical brand deletion requires confirmation and clears the removed brand from catalog filters', async ({ page }) => {
  await mockSession(page, '/catalog', false, { floorId: 'ground-floor' });
  const brand = { id: 'retired-brand', name: 'Example & Co', product_count: 3 };
  let deleted = false;
  let attempts = 0;
  const brandQueries: (string | null)[] = [];
  await page.route('**/api/brands**', route => {
    if (route.request().method() === 'DELETE') {
      const url = new URL(route.request().url());
      expect(url.pathname).toBe('/api/brands/retired-brand');
      expect(url.searchParams.get('confirmation')).toBe(brand.name);
      expect(route.request().headers()['x-floor-id']).toBe('ground-floor');
      attempts++;
      if (attempts === 1) return route.fulfill({ status: 409, json: { detail: 'Move remaining stock first.' } });
      deleted = true;
      return route.fulfill({ json: { ok: true, retired_products: 3 } });
    }
    return route.fulfill({ json: deleted ? [] : [brand] });
  });
  await page.route('**/api/categories**', route => route.fulfill({ json: [] }));
  await page.route('**/api/catalog/facets**', route => route.fulfill({ json: {} }));
  await page.route('**/api/catalog/hierarchy**', route => route.fulfill({ json: { tree: [] } }));
  await page.route('**/api/products/families**', route => {
    brandQueries.push(new URL(route.request().url()).searchParams.get('brand_ids'));
    return route.fulfill({ json: { items: [], total: 0 } });
  });

  await page.goto('/catalog');
  await page.getByTestId('catalog-filter-btn').click();
  const filters = page.getByTestId('catalog-filters');
  await filters.getByRole('button', { name: brand.name, exact: true }).click();
  await filters.getByRole('button', { name: 'Show results' }).click();
  await expect.poll(() => brandQueries.at(-1)).toBe(brand.id);
  await page.getByTestId('open-delete-brand').click();
  const brandRow = page.getByTestId('manage-delete-brand-retired-brand');
  await brandRow.click();
  const dialog = page.getByTestId('confirm-delete-brand');
  await expect(dialog).toContainText('Ground Floor');
  await expect(dialog).toContainText('3 active products');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(attempts).toBe(0);

  await brandRow.click();
  const confirm = page.getByTestId('confirm-delete-brand-confirm');
  await confirm.click();
  await expect(dialog.getByRole('alert')).toHaveText('Move remaining stock first.');
  await confirm.click();
  await expect(brandRow).toHaveCount(0);
  await expect.poll(() => brandQueries.at(-1)).toBe(null);
  expect(attempts).toBe(2);
});

test('catalog staff with category controls cannot delete a brand', async ({ page }) => {
  await mockSession(page, '/catalog', false, { floorId: 'first-floor', staff: {
    id: 'catalog-manager', email: 'manager@example.test', full_name: 'Catalog manager',
    role: 'manager', active: true, floor_ids: ['first-floor'],
  } });
  await page.goto('/catalog');
  await expect(page.getByTestId('open-delete-category')).toBeVisible();
  await expect(page.getByTestId('open-delete-brand')).toHaveCount(0);
});

for (const [floor, unit] of [['first-floor', undefined], ['ground-floor', 'piece'], ['ground-floor', 'sqft']] as const) {
  test(`critical custom catalog product is addable on ${floor}${unit ? ` with ${unit} pricing` : ''}`, async ({ page }) => {
    await mockSession(page, '/catalog', false, { floorId: floor });
    await page.route('**/api/brands**', route => route.fulfill({ json: [] }));
    await page.route('**/api/categories**', route => route.fulfill({ json: [] }));
    await page.route('**/api/catalog/facets**', route => route.fulfill({ json: {} }));
    await page.route('**/api/catalog/hierarchy**', route => route.fulfill({ json: { tree: [] } }));
    let saved = false;
    const attempts: string[] = [];
    await page.route('**/api/products/families**', route => route.fulfill({
      json: saved && new URL(route.request().url()).searchParams.get('q') === 'CUSTOM-1' ? { total: 1, items: [{
      family_key: null, family_name: 'Synthetic product', brand_id: 'brand', category_id: 'category',
      sample_product_id: 'new', floor_id: floor, min_price: 120, max_price: 120,
      product_count: 1, variants: [{ id: 'new', sku: 'CUSTOM-1', price: 120, mrp: 120 }],
      }] } : { items: [], total: 0 },
    }));
    await page.route('**/api/products/catalog-custom', route => {
      const body = route.request().postDataJSON();
      expect(body.name).toBe('Synthetic product');
      expect(body.price).toBe(120);
      expect(body.price_unit).toBe(unit);
      expect(route.request().headers()['x-floor-id']).toBe(floor);
      attempts.push(body.request_id);
      if (attempts.length === 1) return route.fulfill({ status: 503, json: { detail: 'Product save is temporarily unavailable' } });
      saved = true;
      return route.fulfill({ json: { id: 'new', sku: 'CUSTOM-1', brand_id: 'brand', category_id: 'category', floor_id: floor, active: true } });
    });
    await page.goto('/catalog');
    await page.getByTestId('catalog-search').fill('Previously searched SKU');
    await page.getByTestId('add-catalog-product').click();
    await page.getByTestId('custom-catalog-name').fill('Synthetic product');
    if (floor === 'ground-floor') {
      await expect(page.getByTestId('custom-catalog-pricing-unit')).toContainText('Per Piece');
      if (unit === 'sqft') {
        await page.getByTestId('custom-catalog-pricing-unit').click();
        await page.getByRole('menuitem', { name: 'Per Sq. Ft.' }).click();
      }
    }
    await page.getByTestId('custom-catalog-price').fill('120');
    await page.getByTestId('save-catalog-custom-product').click();
    await expect(page.getByRole('alert')).toHaveText('Product save is temporarily unavailable');
    await expect(page.getByTestId('custom-catalog-name')).toHaveValue('Synthetic product');
    await expect(page.getByTestId('custom-catalog-price')).toHaveValue('120');
    await expect(page.getByTestId('family-new')).toHaveCount(0);
    await page.getByTestId('save-catalog-custom-product').click();
    await expect.poll(() => attempts.length).toBe(2);
    expect(attempts[0]).toBe(attempts[1]);
    await expect(page.getByTestId('save-catalog-custom-product')).toHaveCount(0);
    await expect(page.getByTestId('catalog-search')).toHaveValue('CUSTOM-1');
    await expect(page.getByTestId('family-new')).toBeVisible();
  });
}

test('catalog deletion shows progress and permits retry after failure', async ({ page }) => {
  await mockSession(page, '/catalog/product-one', false, { floorId: 'first-floor' });
  await page.route('**/api/brands**', route => route.fulfill({ json: [] }));
  let attempts = 0;
  let release: (() => void) | undefined;
  await page.route('**/api/products/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/products/product-one' && route.request().method() === 'DELETE') {
      attempts++;
      if (attempts === 1) {
        await new Promise<void>(resolve => { release = resolve; });
        return route.fulfill({ status: 503, json: { detail: 'Please retry deletion' } });
      }
      return route.fulfill({ json: { ok: true } });
    }
    if (url.pathname === '/api/products/product-one') return route.fulfill({ json: {
      id:'product-one', sku:'TEST', name:'Test', brand_id:'b', category_id:'c', floor_id:'first-floor',
      price:120, mrp:150, stock:0, images:[], specs:{}, variants:[],
    } });
    return route.fulfill({ json: { items:[], total:0 } });
  });
  await page.goto('/catalog/product-one');
  await page.getByTestId('delete-catalog-product').click();
  const confirmation = page.getByTestId('confirm-delete-catalog-product-confirm');
  expect(attempts).toBe(0);
  await confirmation.click();
  await expect(page.getByTestId('delete-catalog-progress')).toBeVisible();
  await expect(page.getByTestId('delete-catalog-product')).toBeDisabled();
  await expect.poll(() => attempts).toBe(1);
  release?.();
  await expect(page.getByTestId('confirm-delete-catalog-product').getByRole('alert')).toContainText('Please retry deletion');
  await confirmation.click();
  await expect(page).toHaveURL(/\/catalog$/);
  expect(attempts).toBe(2);
});

test('critical tile edit saves a variant rate and confirms removal inside the editor', async ({ page }) => {
  await mockSession(page, '/catalog/tile-variant', false, { floorId: 'ground-floor' });
  let removed = false;
  let saved = {
    id: 'tile-variant', sku: 'PANDA-OC-220', name: 'RIABITA OCRA', size: '220 × 250', brand_id: 'panda',
    category_id: 'tiles', floor_id: 'ground-floor', price: 220, mrp: 220, stock: 0, specs: { price_unit: 'piece' },
    images: [], variants: [], family_key: 'panda-riabita-ocra',
  };
  const sibling = { ...saved, id: 'tile-sibling', sku: 'PANDA-OC-500', size: '500 × 500' };
  await page.route('**/api/brands**', route => route.fulfill({ json: [{ id: 'panda', name: 'PANDA' }] }));
  await page.route('**/api/categories**', route => route.fulfill({ json: [{ id: 'tiles', name: 'Tiles' }] }));
  await page.route(/\/api\/products\?[^/]+/, route => route.fulfill({ json: { items: [sibling], total: 1 } }));
  await page.route('**/api/products/**', route => {
    const { pathname } = new URL(route.request().url());
    const method = route.request().method();
    if (pathname === '/api/products/tile-variant' && method === 'PATCH') {
      const body = route.request().postDataJSON();
      expect(body).toEqual({ price: 221.5, price_unit: 'sqft' });
      saved = { ...saved, price: body.price, specs: { price_unit: body.price_unit } };
    }
    if (pathname === '/api/products/tile-variant' && method === 'DELETE') {
      expect(route.request().headers()['x-floor-id']).toBe('ground-floor');
      removed = true;
      return route.fulfill({ json: { ok: true } });
    }
    if (pathname === '/api/products/tile-variant') return route.fulfill({ json: saved });
    if (pathname === '/api/products/tile-sibling') return route.fulfill({ json: sibling });
    return route.fulfill({ json: { total: 0, items: [] } });
  });
  await page.goto('/catalog/tile-variant');
  await page.getByTestId('manage-images-btn').click();
  await page.getByTestId('product-editor-tab-pricing').click();
  await page.getByTestId('edit-pricing-unit').click();
  await page.getByRole('menuitem', { name: 'Per Sq. Ft.' }).click();
  await page.getByTestId('edit-price').fill('221.50');
  await page.getByTestId('product-editor-save').click();
  await expect(page.getByTestId('product-editor-save')).toHaveText('Saved');
  await page.getByTestId('product-editor-cancel').click();
  await page.reload();
  await expect(page.getByText('per sq.ft', { exact: true })).toBeVisible();
  await expect(page.getByText('2 variants', { exact: true })).toBeVisible();
  await page.getByTestId('manage-images-btn').click();
  await page.getByTestId('edit-delete-product').click();
  expect(removed).toBe(false);
  const confirm = page.getByTestId('confirm-delete-edited-product');
  await expect(confirm).toContainText('Delete this variant?');
  await expect(confirm).toContainText('PANDA-OC-220');
  await expect(confirm).toContainText('220 × 250');
  await page.getByTestId('confirm-delete-edited-product-confirm').click();
  await expect(page).toHaveURL(/\/catalog$/);
  expect(removed).toBe(true);
});

for (const floor of ['second-floor', 'third-floor']) {
  test(`critical catalog addition is not introduced on ${floor}`, async ({ page }) => {
    await mockSession(page, '/catalog', false, { floorId: floor });
    await page.goto('/catalog');
    await expect(page.getByTestId('add-catalog-product')).toHaveCount(0);
  });
}

for (const floor of ['first-floor', 'ground-floor']) {
  test(`critical catalog detail deletes selected product on ${floor}`, async ({ page }) => {
    await mockSession(page, '/catalog/product-one', false, { floorId: floor });
    await page.route('**/api/brands**', route => route.fulfill({ json: [] }));
    await page.route('**/api/products/**', route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/products/product-one' && route.request().method() === 'DELETE') {
        expect(route.request().headers()['x-floor-id']).toBe(floor);
        return route.fulfill({ json: { ok: true } });
      }
      if (url.pathname === '/api/products/product-one') return route.fulfill({ json: {
        id: 'product-one', sku: 'SYNTHETIC', name: 'Synthetic product', brand_id: 'b', category_id: 'c', floor_id: floor,
        price: 120, mrp: 150, stock: 0, images: [], specs: {}, variants: [],
      } });
      return route.fulfill({ json: { items: [], total: 0 } });
    });
    await page.goto('/catalog/product-one');
    await page.getByTestId('delete-catalog-product').click();
    await page.getByTestId('confirm-delete-catalog-product-confirm').click();
    await expect(page).toHaveURL(/\/catalog$/);
  });
}
