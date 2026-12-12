import { expect, test } from "@playwright/test";
import { mockSession } from "./audit-fixtures";

const bag = {
  id: "mapei-grey", name: "KERABOND PLUS GREY", sku: "KERABOND", category_id: "adhesives",
  price: 800, mrp: 1350, brand_name: "MAPEI", images: [],
  specs: { product_type: "tiles_chemicals", price_unit: "bag", package_weight_kg: 25, packaging_unit: "Bag", minimum_purchase_quantity: 225 },
};
const tile = {
  id: "dimore-tile", name: "FIOR DI PESCO", sku: "FIOR-1", category_id: "tiles",
  price: 360, mrp: 360, brand_name: "DIMORE", images: [], size: "1200 × 2400", finish: "LUMINOSO",
  specs: { price_unit: "sqft", sqft_per_box: 31, pcs_per_box: 1 },
};

for (const width of [390, 1360]) {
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
    await page.goto("/tiles/quotation");
    await page.getByRole("button", { name: "Select a product", exact: true }).click();
    await page.getByRole("button", { name: "Tiles Chemicals", exact: true }).click();
    await expect(page.getByTestId("tiles-picker-card-dimore-tile")).toHaveCount(0);
    const chemical = page.getByTestId("tiles-picker-card-mapei-grey");
    await expect(chemical).toContainText("25 kg");
    await expect(chemical).toContainText("per bag");
    await chemical.click();

    await expect(page.locator('[data-testid="tiles-size-0"], [data-testid="mobile-size-0"]')).toHaveCount(0);
    const offer = page.locator('[data-testid="tiles-offer-rate-0"], [data-testid="mobile-offerRate-0"]');
    await expect(offer).toHaveValue("800");
    await offer.fill("760");
    await page.locator('[data-testid="tiles-total-box-0"], [data-testid="mobile-totalBox-0"]').fill("50");
    await expect(page.locator('[data-testid="tiles-total-0"], [data-testid="mobile-total-0"]')).toHaveText("₹38,000.00");
    await expect(page.getByText("Supplier minimum: 225 bags")).toBeVisible();
    await page.getByLabel("Transportation amount (₹, optional)").fill("600");
    await expect(page.getByText("₹38,600.00", { exact: true }).first()).toBeVisible();

    await page.locator('[data-testid="tiles-add-row"], [data-testid="mobile-add-row"]').click();
    await page.locator('[data-testid="tiles-product-1"], [data-testid="mobile-select-product-1"]').click();
    await page.getByTestId("tiles-picker-card-dimore-tile").click();
    await expect(page.getByText("Tiles subtotal", { exact: false })).toBeVisible();
    await expect(page.getByText("Chemicals subtotal", { exact: false })).toBeVisible();
    await expect(page.locator('[data-testid="tiles-rate-box-1"], [data-testid="mobile-rate-box-1"]')).toHaveText("₹11,160.00");
    await expect(page.getByText("₹49,760.00", { exact: true }).first()).toBeVisible();
  });
}
