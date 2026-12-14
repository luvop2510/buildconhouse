import { expect, test } from "@playwright/test";
import { mockSession } from "./audit-fixtures";

const bag = {
  id: "mapei-grey", name: "KERABOND PLUS GREY", sku: "KERABOND", category_id: "adhesives",
  price: 650, mrp: 1350, brand_name: "MAPEI", images: [],
  specs: { product_type: "tiles_chemicals", price_unit: "bag", package_weight_kg: 40, packaging_unit: "Bag", minimum_purchase_quantity: 225 },
};
const tile = {
  id: "dimore-tile", name: "FIOR DI PESCO", sku: "FIOR-1", category_id: "tiles",
  price: 360, mrp: 360, brand_name: "DIMORE", images: [], size: "1200 × 2400", finish: "LUMINOSO",
  specs: { price_unit: "sqft", sqft_per_box: 31, pcs_per_box: 1 },
};

for (const width of [390, 820, 1440]) {
  test(`Tiles and Chemicals share one quotation at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await mockSession(page, "/tiles/quotation", false, { seedStorageOnce: true });
    await page.route("**/api/categories", route => route.fulfill({ json: [{ id: "adhesives", name: "TILES CHEMICALS" }] }));
    await page.route("**/api/products?**", route => {
      const categories = new URL(route.request().url()).searchParams.getAll("category_ids");
      const items = categories.includes("adhesives") ? [bag] : [tile, bag];
      return route.fulfill({ json: { items, total: items.length } });
    });
    await page.route("**/api/products/dimore-tile/size-variants", route => route.fulfill({ json: { product: tile, available_sizes: [tile.size] } }));
    await page.route("**/api/quotations?**", route => route.fulfill({ json: [] }));
    let saved = {
      id: "chemical-quote", number: "TQ-CHEM-001", status: "draft", doc_type: "tiles_quotation", floor_id: "ground-floor",
      address_snapshot: "Site 1, Rajkot", customer_name: "Test Customer", customer_id: "test-customer",
      items: [] as Record<string, unknown>[], updated_at: "2026-12-10T12:00:00Z",
    };
    const writes: Record<string, any>[] = [];
    await page.route("**/api/quotations/chemical-quote**", route => {
      if (route.request().method() === "PATCH") {
        const payload = route.request().postDataJSON();
        writes.push(payload);
        saved = { ...saved, ...payload, items: payload.items.map((item: Record<string, unknown>, index: number) => ({
          ...item, id: item.id ?? `chemical-line-${index}`, catalog_price: item.quantity_unit === "Bag" ? bag.price : tile.price,
        })), updated_at: new Date().toISOString() };
      }
      return route.fulfill({ json: saved });
    });
    const path = "/tiles/quotation?id=chemical-quote";
    await page.goto(path);
    await page.getByRole("button", { name: "Select a product", exact: true }).click();
    await page.getByRole("button", { name: "Tiles Chemicals", exact: true }).click();
    await expect(page.getByTestId("tiles-picker-card-dimore-tile")).toHaveCount(0);
    const chemical = page.getByTestId("tiles-picker-card-mapei-grey");
    await expect(chemical).toContainText("40 kg");
    await expect(chemical).toContainText("per bag");
    await chemical.click();

    await expect(page.locator('[data-testid="tiles-size-0"], [data-testid="mobile-size-0"]')).toHaveCount(0);
    const base = page.locator('[data-testid="tiles-base-rate-0"], [data-testid="mobile-baseRatePerBag-0"]');
    const offer = page.locator('[data-testid="tiles-offer-rate-0"], [data-testid="mobile-offerRate-0"]');
    const qty = page.locator('[data-testid="tiles-total-box-0"], [data-testid="mobile-totalBox-0"]');
    const total = page.locator('[data-testid="tiles-total-0"], [data-testid="mobile-total-0"]');
    await expect(base).toHaveValue("650");
    await expect(offer).toHaveValue("650");
    await base.fill("670");
    await expect(offer).toHaveValue("650");
    await offer.fill("640");
    await expect(base).toHaveValue("670");
    for (const [count, amount] of [["1", "₹640.00"], ["30", "₹19,200.00"], ["100", "₹64,000.00"]]) {
      await qty.fill(count);
      await expect(total).toHaveText(amount);
    }
    await expect(page.getByText(/Supplier minimum/)).toHaveCount(0);
    await page.getByLabel("Transportation amount (₹, optional)").fill("600");
    await expect(page.getByText("₹64,600.00", { exact: true }).first()).toBeVisible();
    await expect.poll(() => writes.at(-1)?.items?.[0]).toMatchObject({
      base_rate_per_bag: 670, offer_rate: 640, unit_price: 640, qty: 100, package_weight_kg: 40,
    });
    expect(writes.at(-1)?.items?.[0]).not.toHaveProperty("minimum_purchase_quantity");
    await page.reload();
    await expect(base).toHaveValue("670");
    await expect(offer).toHaveValue("640");
    await expect(qty).toHaveValue("100");
    await expect(total).toHaveText("₹64,000.00");

    await page.locator('[data-testid="tiles-add-row"], [data-testid="mobile-add-row"]').click();
    await page.locator('[data-testid="tiles-product-1"], [data-testid="mobile-select-product-1"]').click();
    await page.getByTestId("tiles-picker-card-dimore-tile").click();
    await expect(page.getByText("Tiles subtotal", { exact: false })).toBeVisible();
    await expect(page.getByText("Chemicals subtotal", { exact: false })).toBeVisible();
    await expect(page.locator('[data-testid="tiles-rate-box-1"], [data-testid="mobile-rate-box-1"]')).toHaveText("₹11,160.00");
    await expect(page.getByText("₹75,760.00", { exact: true }).first()).toBeVisible();
  });
}
