import { expect, test } from "@playwright/test";
import { mockSession } from "./audit-fixtures";

test("critical Sanitary quotation copies and replaces customers through separate actions", async ({ page }) => {
  await mockSession(page, "/quotations/source-quote", false);

  const quote = {
    id: "source-quote", number: "Q-2026-00421", customer_id: "original-customer",
    customer_name: "Original Customer", created_by_name: "Audit Owner",
    phone_snapshot: "9909906652", floor_id: "first-floor", status: "draft",
    grand_total: 500, subtotal: 500, discount_total: 0, rooms: ["Bathroom"],
    created_at: "2026-01-05T10:00:00Z", updated_at: "2026-01-10T20:00:00Z",
    items: [{ id: "line-one", sku: "BASIN-1", name: "Bathroom basin", qty: 1, unit_price: 500, room: "Bathroom" }],
  };
  const copied = { ...quote, id: "copied-quote", number: "Q-2026-00422", customer_id: "brother", customer_name: "Brother Customer" };
  const replaced = {
    ...quote, customer_id: "replacement", customer_name: "Replacement Customer",
    phone_snapshot: "9000000000", updated_at: "2026-01-18T10:00:00Z",
  };
  const groundCustomer = { id: "ground-profile", kind: "customer", floor_id: "ground-floor", name: "Ground Customer", phone: "9000000000" };
  const linked = { ...replaced, customer_id: "linked-sanitary-profile", customer_name: groundCustomer.name };
  let current = quote;
  const writes: Array<{ method: string; body: Record<string, unknown> }> = [];

  await page.route(/\/api\/quotations\/(source-quote|copied-quote)(?:\?[^/]*)?$/, route => {
    expect(route.request().method()).toBe("GET");
    return route.fulfill({ json: route.request().url().includes("copied-quote") ? copied : current });
  });
  await page.route(/\/api\/quotations\/(source-quote|copied-quote)\/completion$/, route => route.fulfill({ json: { purchase_completion_status: "active" } }));
  await page.route(/\/api\/quotations\/(source-quote|copied-quote)\/breakdown$/, route => route.fulfill({ json: { lines: [] } }));
  await page.route(/\/api\/activity\/quotation\/(source-quote|copied-quote)$/, route => route.fulfill({ json: [] }));
  await page.route(/\/api\/purchase-orders\?quotation_id=/, route => route.fulfill({ json: [] }));
  await page.route(/\/api\/customers\?search=Replacement&limit=20$/, route => route.fulfill({ json: [
    { id: "replacement", name: "Replacement Customer", phone: "9000000000" },
  ] }));
  await page.route(/\/api\/customer-search\/candidates\?/, route => {
    const name = new URL(route.request().url()).searchParams.get("name");
    return route.fulfill({ json: name === groundCustomer.name ? [groundCustomer] : [
      { id: quote.customer_id, kind: "customer", floor_id: quote.floor_id, name: quote.customer_name, phone: quote.phone_snapshot },
    ] });
  });
  await page.route("**/api/quotations/source-quote/change-customer", async route => {
    expect(route.request().headers()["x-floor-id"]).toBe("first-floor");
    const method = route.request().method();
    const body = route.request().postDataJSON();
    writes.push({ method, body });
    if (writes.length === 1) return route.fulfill({ status: 503, json: { detail: "Connection interrupted. Try again." } });
    if (method === "PATCH") current = body.customer_floor_id === groundCustomer.floor_id ? linked : replaced;
    return route.fulfill({ json: method === "POST" ? copied : current });
  });

  await page.goto("/quotations/source-quote");
  await expect(page.getByRole("heading", { name: "Original Customer" })).toBeVisible();
  await expect(page.getByText(/Last activity.*11 Jan 2026/)).toBeVisible();
  await page.getByTestId("open-quotation-customer-change").click();
  const sheet = page.getByTestId("change-quotation-customer-sheet");
  await expect(sheet).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  expect(writes).toHaveLength(0);
  await page.getByTestId("choose-copy-quotation").click();
  await page.getByTestId("quotation-change-new-customer").click();
  await page.getByTestId("quotation-change-customer-name").fill("Brother Customer");
  const confirm = page.getByTestId("confirm-quotation-customer-change");
  await expect(confirm).toBeDisabled();
  await page.getByTestId("quotation-change-keep-mobile").click();
  await confirm.click();
  const identity = page.getByRole("dialog", { name: "Check for an existing customer" });
  await expect(identity.getByText("Original Customer")).toBeVisible();
  await identity.getByRole("button", { name: "Create separate customer" }).click();
  await confirm.click();
  await expect(sheet.getByText("Connection interrupted. Try again.")).toBeVisible();
  await confirm.click();
  await expect(page.getByRole("heading", { name: "Brother Customer" })).toBeVisible();
  await expect(page.getByText("Q-2026-00422", { exact: true })).toBeVisible();
  await expect(page.getByText("Bathroom basin", { exact: true })).toBeVisible();
  expect(writes.slice(0, 2)).toEqual([writes[0], writes[0]]);
  expect(writes[0]).toMatchObject({
    method: "POST", body: { action: "copy", new_customer: { name: "Brother Customer" }, phone_mode: "keep",
      expected_updated_at: quote.updated_at, request_key: expect.any(String) },
  });

  await page.goto("/quotations/source-quote");
  await expect(page.getByRole("heading", { name: "Original Customer" })).toBeVisible();
  await page.getByTestId("open-quotation-customer-change").click();
  await page.getByTestId("choose-replace-quotation-customer").click();
  await page.getByTestId("quotation-change-customer-search").fill("Replacement");
  await page.getByTestId("quotation-change-customer-replacement").click();
  await page.getByTestId("quotation-change-different-mobile").click();
  await expect(confirm).toBeDisabled();
  await page.getByTestId("quotation-change-mobile").fill("9000000000");
  await confirm.click();
  await expect(page.getByRole("heading", { name: "Replacement Customer" })).toBeVisible();
  await expect(page.getByText("Q-2026-00421", { exact: true })).toBeVisible();
  await expect(page.getByText(/Last activity.*18 Jan 2026/)).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: "Replacement Customer" })).toBeVisible();
  expect(writes).toHaveLength(3);
  expect(writes[2]).toMatchObject({
    method: "PATCH", body: { action: "replace", customer_id: "replacement", phone_mode: "different",
      phone: "9000000000", expected_updated_at: quote.updated_at, request_key: expect.any(String) },
  });

  await page.getByTestId("edit-quotation").click();
  await expect(page.getByTestId("quotation-workspace")).toBeVisible();
  const exitFullscreen = page.getByTestId("expand-quotation-workspace");
  if (await exitFullscreen.isVisible()) await exitFullscreen.click();
  await page.getByTestId("quotation-details-toggle").click();
  await page.getByRole("button", { name: "Change customer / Copy quotation", exact: true }).click();
  await expect(sheet).toBeVisible();
  expect(writes).toHaveLength(3);

  await page.getByTestId("choose-replace-quotation-customer").click();
  await page.getByTestId("quotation-change-new-customer").click();
  await page.getByTestId("quotation-change-customer-name").fill(groundCustomer.name);
  await page.getByTestId("quotation-change-keep-mobile").click();
  await confirm.click();
  await identity.getByRole("button", { name: `Use ${groundCustomer.name}`, exact: true }).click();
  expect(writes).toHaveLength(3);
  await confirm.click();
  await expect(page.getByRole("heading", { name: groundCustomer.name })).toBeVisible();
  await expect(page.getByText("Q-2026-00421", { exact: true })).toBeVisible();
  expect(writes).toHaveLength(4);
  expect(writes[3]).toMatchObject({
    method: "PATCH", body: { action: "replace", customer_id: groundCustomer.id, customer_floor_id: groundCustomer.floor_id,
      phone_mode: "keep", expected_updated_at: replaced.updated_at, request_key: expect.any(String) },
  });
  expect(writes[3].body).not.toHaveProperty("new_customer");
});
