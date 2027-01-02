import { expect, test, type Page } from '@playwright/test';
import { mockSession } from './audit-fixtures';

async function familyCatalog(page: Page, path: string) {
  await mockSession(page, path, false);
  const mutations: { path: string; body: any }[] = [];
  const silver = { id: 'family-silver', sku: 'SILVER-SKU', name: 'Family Basin', price: 100, mrp: 120, stock: 3, finish: 'Chrome', colour: 'Silver', size: '30 cm', images: [], specs: {} };
  const black = { ...silver, id: 'family-black', sku: 'BLACK-SKU', price: 150, colour: 'Black', finish: 'Black', variant_label: '' };
  const brands = [{ id: 'brand-a', name: 'Brand A', product_count: 1 }, { id: 'brand-b', name: 'Brand B', product_count: 1 }];
  const categories = [{ id: 'basins', name: 'Basins', product_count: 1 }, { id: 'showers', name: 'Showers', product_count: 1 }];
  const family = () => ({ family_key: 'family-basin', family_name: 'Family Basin', brand_id: 'brand-a', category_id: 'basins', sample_product_id: silver.id, floor_id: 'first-floor', min_price: 100, max_price: 150, product_count: 2, variants: [silver, black] });
  await page.route('**/api/brands**', route => route.fulfill({ json: brands }));
  await page.route('**/api/categories**', route => route.fulfill({ json: categories }));
  await page.route('**/api/catalog/facets**', route => route.fulfill({ json: { finishes: [{ value: 'Chrome' }, { value: 'Black' }], colours: [{ value: 'Silver' }, { value: 'Black' }], sizes: [{ value: '30 cm' }, { value: '50 cm' }] } }));
  await page.route('**/api/catalog/hierarchy**', route => route.fulfill({ json: { tree: brands.map(brand => ({ brand, product_count: 1, categories: categories.map(category => ({ category, subcategories: [] })) })) } }));
  await page.route('**/api/products/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/products/families') return route.fulfill({ json: { total: 1, items: [family()] } });
    if (url.pathname === '/api/products/family-black' && route.request().method() === 'PATCH') {
      const body = route.request().postDataJSON();
      mutations.push({ path: url.pathname, body }); Object.assign(black, body);
    }
    if (url.pathname === '/api/products/family-black') return route.fulfill({ json: { ...black, brand_id: 'brand-a', category_id: 'basins', floor_id: 'first-floor', family_key: 'family-basin' } });
    if (url.pathname === '/api/products/family-silver') return route.fulfill({ json: { ...silver, brand_id: 'brand-a', category_id: 'basins', floor_id: 'first-floor', family_key: 'family-basin' } });
    return route.fulfill({ json: { items: [], total: 0 } });
  });
  await page.route('**/api/referrers**', route => route.fulfill({ json: [] }));
  await page.route('**/api/quotations/recent**', route => route.fulfill({ json: [] }));
  return { mutations, black };
}

test('critical catalog multi-select keeps two brands categories and finishes in its backend query', async ({ page }) => {
  await familyCatalog(page, '/catalog');
  await page.goto('/catalog');
  await expect(page.getByTestId('family-family-basin')).toHaveCount(1);
  await page.getByRole('button', { name: 'Catalog filters', exact: true }).click();
  const sheet = page.getByTestId('catalog-filters');
  // Categorical filters load immediately. Observe before selecting the last
  // filter so a fast response cannot finish before the listener is installed.
  const response = page.waitForResponse(res => {
    const url = new URL(res.url());
    return url.pathname === '/api/products/families' && url.searchParams.getAll('brand_ids').length === 2 && url.searchParams.getAll('category_ids').length === 2 && url.searchParams.getAll('finishes').length === 2;
  });
  for (const label of ['Brand A', 'Brand B', 'Basins', 'Showers', 'Chrome', 'Black']) await sheet.getByRole('button', { name: label, exact: true }).first().click();
  await sheet.getByRole('button', { name: 'Show results', exact: true }).click();
  await response;
  await expect(page.getByTestId('family-family-basin')).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});

test('critical sanitary catalog stays visible after a delayed floor request is cancelled', async ({ page }) => {
  await familyCatalog(page, '/catalog');
  let releaseFirst!: () => void;
  let firstStarted!: () => void;
  const started = new Promise<void>(resolve => { firstStarted = resolve; });
  const pending = new Promise<void>(resolve => { releaseFirst = resolve; });
  let holdFirst = true;
  await page.route('**/api/products/families?**', async route => {
    const floor = route.request().headers()['x-floor-id'];
    if (floor === 'first-floor' && holdFirst) {
      holdFirst = false;
      firstStarted();
      await pending;
    }
    const name = floor === 'first-floor' ? 'Sanitary Basin' : 'Tile Family';
    await route.fulfill({ json: { total: 1, items: [{ family_key: floor, family_name: name, brand_id: 'brand-a', category_id: 'basins', sample_product_id: `${floor}-product`, floor_id: floor, min_price: 100, max_price: 100, product_count: 1, variants: [{ id: `${floor}-product`, sku: `${floor}-sku`, price: 100, mrp: 100 }] }] } });
  });
  await page.goto('/catalog');
  await started;
  await page.getByTestId('floor-switcher').filter({ visible: true }).first().click();
  await page.getByRole('menuitem', { name: 'Ground Floor', exact: true }).click();
  releaseFirst();
  await expect(page.getByTestId('family-ground-floor')).toBeVisible();
  await expect(page.getByTestId('family-first-floor')).toHaveCount(0);
  await page.getByTestId('floor-switcher').filter({ visible: true }).first().click();
  await page.getByRole('menuitem', { name: 'The Sanitary Bathroom', exact: true }).click();
  await expect(page.getByTestId('family-first-floor')).toBeVisible();
  await expect(page.getByTestId('family-ground-floor')).toHaveCount(0);
  await expect(page.getByText("Couldn't load the catalog", { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});

test('critical grouped builder selects second SKU and persists its color name without changing the first SKU', async ({ page }) => {
  const fixture = await familyCatalog(page, '/quotations/new');
  await page.goto('/quotations/new');
  const browse = page.getByTestId('empty-browse-catalog');
  if (await browse.isVisible()) await browse.click();
  await expect(page.getByTestId('product-card-SILVER-SKU')).toBeVisible();
  await expect(page.getByTestId('product-card-SILVER-SKU')).toHaveCount(1);
  await expect(page.getByTestId('product-card-BLACK-SKU')).toHaveCount(0);
  await page.getByRole('button', { name: 'View Family Basin', exact: true }).click();
  await page.getByTestId('pm-variant-BLACK-SKU').click();
  await page.getByTestId('pm-edit-color-variant-name').click();
  await page.getByTestId('pm-color-variant-name').fill('Midnight Black');
  await page.getByTestId('pm-save-color-variant-name').click();
  await expect(page.getByTestId('pm-variant-BLACK-SKU')).toHaveAccessibleName('Midnight Black · 30 cm, selected');
  expect(fixture.mutations).toEqual([{ path: '/api/products/family-black', body: { variant_label: 'Midnight Black' } }]);
  await page.getByTestId('pm-variant-SILVER-SKU').click();
  await expect(page.getByTestId('pm-variant-SILVER-SKU')).toHaveAccessibleName('Chrome · 30 cm · Silver, selected');
  expect(fixture.black.sku).toBe('BLACK-SKU');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
});

test('critical color rename previews immediately and restores the previous label after rejection', async ({ page }) => {
  await familyCatalog(page, '/quotations/new');
  let releaseWrite: () => void = () => {};
  const acknowledgement = new Promise<void>(resolve => { releaseWrite = resolve; });
  await page.route('**/api/products/family-black', async route => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    await acknowledgement;
    return route.fulfill({ status: 503, json: { detail: 'Fixture declined' } });
  });
  await page.goto('/quotations/new');
  const browse = page.getByTestId('empty-browse-catalog');
  if (await browse.isVisible()) await browse.click();
  await page.getByRole('button', { name: 'View Family Basin', exact: true }).click();
  await page.getByTestId('pm-variant-BLACK-SKU').click();
  await page.getByTestId('pm-edit-color-variant-name').click();
  await page.getByTestId('pm-color-variant-name').fill('Midnight Black');
  await page.getByTestId('pm-save-color-variant-name').click();
  try {
    await expect(page.getByTestId('pm-variant-BLACK-SKU')).toHaveAccessibleName('Midnight Black · 30 cm, selected');
    await expect(page.getByTestId('pm-color-variant-name')).toHaveCount(0);
    await expect(page.getByTestId('pm-edit-color-variant-name')).toHaveText('Saving color name…');
  } finally {
    releaseWrite();
  }
  await expect(page.getByTestId('pm-variant-BLACK-SKU')).toHaveAccessibleName(/^Black/);
  await expect(page.getByTestId('pm-color-variant-name')).toHaveValue('Midnight Black');
  await expect(page.getByText('Fixture declined. Previous name restored. Try again.', { exact: true })).toBeVisible();
});

// Supplier family text is not globally unique. This deliberately puts each
// namespace across server pages, so client deduplication cannot drop a card.
test('critical sanitary family pagination preserves reused supplier keys across brands and categories', async ({ page }) => {
  await familyCatalog(page, '/catalog');
  const namespaces = [
    { brand_id: 'brand-a', category_id: 'basins', family_name: 'Alpha Basin' },
    { brand_id: 'brand-b', category_id: 'basins', family_name: 'Beta Basin' },
    { brand_id: 'brand-a', category_id: 'showers', family_name: 'Alpha Shower' },
  ];
  const families = namespaces.map((namespace, index) => ({
    ...namespace, family_key: 'supplier-reused-family', floor_id: 'first-floor',
    sample_product_id: `namespace-product-${index}`, min_price: 100, max_price: 100,
    product_count: 1, variants: [{ id: `namespace-product-${index}`, sku: `NS-${index}`, price: 100, mrp: 100 }],
  }));
  const fillers = Array.from({ length: 59 }, (_, index) => ({
    ...families[0], family_key: `filler-${index}`, family_name: `Filler ${index}`,
    sample_product_id: `filler-${index}`, variants: [{ id: `filler-${index}`, sku: `FILL-${index}`, price: 100, mrp: 100 }],
  }));
  const catalog = [families[0], ...fillers, ...families.slice(1)];
  const pages: number[] = [];
  const errors: string[] = [];
  page.on('console', message => {
    if (message.type() === 'error' && /same key|unique.*key/i.test(message.text())) errors.push(message.text());
  });
  await page.route('**/api/products/families?**', route => {
    const skip = Number(new URL(route.request().url()).searchParams.get('skip') || 0);
    pages.push(skip);
    return route.fulfill({ json: { total: catalog.length, items: catalog.slice(skip, skip + Number(new URL(route.request().url()).searchParams.get('limit') || 50)) } });
  });
  await page.goto('/catalog');
  await expect(page.getByRole('button', { name: 'View Brand A Alpha Basin', exact: true })).toBeVisible();
  // Scroll the actual native-web list; virtualization can extend its content
  // height as rows render, so continue until the next page is requested.
  const scrollToEnd = async () => {
    await page.getByRole('main', { name: 'Workspace content' }).evaluate(async main => {
      const scroller = Array.from(main.querySelectorAll<HTMLElement>('*'))
        .filter(element => element.clientHeight > 100 && /auto|scroll/.test(getComputedStyle(element).overflowY) && element.scrollHeight > element.clientHeight)
        .sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight))[0];
      if (!scroller) throw new Error('Catalog scroll container not found');
      scroller.scrollTop = scroller.scrollHeight;
      // Let native-web apply the scroll event and virtual row measurements
      // before deciding whether the newly mounted destination is reachable.
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    });
  };
  await expect.poll(async () => {
    await scrollToEnd();
    return page.getByRole('button', { name: 'View Brand A Alpha Shower', exact: true }).count();
  }).toBe(1);
  const last = page.getByRole('button', { name: 'View Brand A Alpha Shower', exact: true });
  // WebKit can apply a pending virtual-list scroll adjustment after the
  // second page mounts. Reposition the real scroller before locating a card
  // that virtualization may have unmounted; no timing budget is increased.
  await expect.poll(async () => {
    await scrollToEnd();
    return await last.isVisible() && await page.getByRole('button', { name: 'View Brand B Beta Basin', exact: true }).isVisible();
  }).toBe(true);
  await expect(last).toBeVisible();
  await expect(page.getByTestId('catalog-end-of-list')).toHaveText('Showing all 62 families');
  expect(pages).toEqual([0, 50]);
  expect(errors).toEqual([]);
  await last.click();
  await expect(page).toHaveURL(/\/catalog\/namespace-product-2$/);
});

test('critical Grohe catalog keeps one card and switches named finishes on the exact listing', async ({ page }) => {
  await mockSession(page, '/catalog', false, { floorId: 'first-floor' });
  const brand = { id: 'grohe', name: 'Grohe', product_count: 2 };
  const category = { id: 'plates', name: 'Flush Plates', product_count: 2 };
  const common = {
    name: 'Nova plate', family_key: 'grohe:sku:37601', floor_id: 'first-floor',
    brand_id: brand.id, category_id: category.id, images: [], tags: [], stock: 0, grohe_source_order: 1,
  };
  const chrome = { ...common, id: 'nova-chrome', listing_id: 'chrome-plate', sku: '37601000', finish: 'Chrome', finish_code: '000', price: 100, mrp: 100 };
  const graphite = { ...common, id: 'nova-graphite', listing_id: 'graphite-plate', sku: '37601AL0', finish: 'Hard Graphite Matte', finish_code: 'AL0', price: 150, mrp: 150 };
  const gold = { ...common, id: 'nova-gold', sku: '37601GL0', finish: 'Glossy Gold', price: 175, mrp: 175, active: true, grohe_source_order: undefined };
  const inspected: string[] = [];
  let savedGold = false;
  await page.route('**/api/products/catalog-custom', route => {
    expect(route.request().postDataJSON()).toMatchObject({ sku: gold.sku, brand_id: brand.id, category_id: category.id, finish: gold.finish });
    savedGold = true;
    return route.fulfill({ json: gold });
  });
  await page.route('**/api/brands**', route => route.fulfill({ json: [brand] }));
  await page.route('**/api/categories**', route => route.fulfill({ json: [category] }));
  await page.route('**/api/catalog/hierarchy**', route => route.fulfill({ json: { tree: [{ brand, product_count: 2, categories: [{ category, subcategories: [] }] }] } }));
  await page.route('**/api/products?**', route => route.fulfill({ json: { items: [chrome, graphite], total: 2 } }));
  await page.route('**/api/products/families?**', route => {
    const variants = savedGold ? [gold, chrome, graphite] : [chrome, graphite];
    const representative = variants[0];
    return route.fulfill({ json: { total: 1, items: [{
      ...common, family_name: common.name, listing_id: 'listing_id' in representative ? representative.listing_id : null,
      sample_product_id: representative.id, min_price: 100, max_price: savedGold ? gold.price : graphite.price,
      product_count: variants.length, variants,
    }] } });
  });
  await page.route(/\/api\/products\/(nova-chrome|nova-graphite|nova-gold)(\?.*)?$/, route => {
    const url = new URL(route.request().url());
    const product = [chrome, graphite, gold].find(item => url.pathname.endsWith(item.id))!;
    inspected.push(url.searchParams.get('catalog_entry_id') || '');
    return route.fulfill({ json: { ...product, family_variants: savedGold ? [gold, chrome, graphite] : [chrome, graphite] } });
  });

  await page.goto('/catalog');
  await page.getByTestId('mode-toggle').getByText('Variants', { exact: true }).click();
  await page.getByRole('button', { name: 'Catalog filters', exact: true }).click();
  const filters = page.getByTestId('catalog-filters');
  await filters.getByRole('button', { name: 'Grohe', exact: true }).click();
  await filters.getByRole('button', { name: 'Show results', exact: true }).click();
  const card = page.getByTestId('family-chrome-plate');
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('2 finishes');
  await expect(card).toContainText('Chrome');
  await expect(page.getByTestId('mode-toggle')).toHaveCount(0);
  await card.click();
  const chromeChoice = page.getByRole('button', { name: 'Select Chrome variant' });
  const graphiteChoice = page.getByRole('button', { name: 'Select Hard Graphite Matte variant' });
  await expect(chromeChoice).toHaveAttribute('aria-pressed', 'true');
  await graphiteChoice.click();
  await expect(graphiteChoice).toHaveAttribute('aria-pressed', 'true');
  await expect(chromeChoice).toBeEnabled();
  await expect(page).toHaveURL(/nova-graphite\?catalogEntryId=graphite-plate/);
  await expect.poll(() => inspected).toEqual(['chrome-plate', 'graphite-plate']);
  await expect(page.getByText('37601AL0', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('AL0', { exact: true })).toHaveCount(0);
  await chromeChoice.click();
  await expect(chromeChoice).toHaveAttribute('aria-pressed', 'true');

  await page.goto('/catalog');
  await page.getByTestId('add-catalog-product').click();
  const form = page.getByRole('dialog', { name: 'Add custom product' });
  await form.getByRole('button', { name: 'Grohe', exact: true }).click();
  await form.getByRole('button', { name: 'Flush Plates', exact: true }).click();
  await form.getByTestId('custom-catalog-name').fill(gold.name);
  await form.getByRole('textbox', { name: 'Grohe article number', exact: true }).fill(gold.sku);
  await form.getByRole('textbox', { name: 'Finish name (optional)', exact: true }).fill(gold.finish);
  await form.getByTestId('custom-catalog-price').fill(String(gold.price));
  await form.getByTestId('save-catalog-custom-product').click();
  await expect(page.getByTestId('catalog-search')).toHaveValue(gold.sku);
  const matched = page.getByTestId('family-grohe:sku:37601');
  await expect(matched).toHaveCount(1);
  await expect(matched).toContainText('3 finishes');
  await page.goto('/catalog');
  await expect(matched).toContainText('Glossy Gold');
  await matched.click();
  await expect(page.getByRole('button', { name: 'Select Glossy Gold variant' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Select Hard Graphite Matte variant' })).toBeEnabled();
});
