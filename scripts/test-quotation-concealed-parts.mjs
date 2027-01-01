import assert from "node:assert/strict";
import { addProductAndConcealedPart, catalogAvailability, syncDefaultIncludedParts, wcCombinations } from "../src/components/quotation/helpers/concealedParts.ts";

const product = {
  id: "trim", sku: "TRIM-1", name: "Wall mixer trim", price: 9000, mrp: 10000,
  category_id: "mixers", images: [], concealed_part: {
    sku: "BODY-1", product_id: "body", name: "Concealed body", unit_price: 4000, mrp: 4500, qty: 1,
  },
};
let nextId = 0;
const id = (value) => `${value}-new-${nextId++}`;
const once = addProductAndConcealedPart([], product, undefined, "Master Bath", id, []);
assert.equal(once.length, 2);
assert.deepEqual(once.map((line) => [line.product_id, line.qty]), [["trim", 1], ["body", 1]]);
const twice = addProductAndConcealedPart(once, product, undefined, "Master Bath", id, []);
assert.equal(twice.length, 2);
assert.deepEqual(twice.map((line) => [line.product_id, line.qty]), [["trim", 2], ["body", 2]]);
const inOtherRoom = addProductAndConcealedPart(twice, product, undefined, "Guest Bath", id, []);
assert.equal(inOtherRoom.length, 4);

// The pure quotation expansion accepts the server-confirmed association.
// The modal persists this value before adding and mirrors it into its picker.
const selected = { sku: "BODY-2", product_id: "selected-body", name: "Selected body", unit_price: 4800, qty: 1 };
const quoted = addProductAndConcealedPart([], product, { sku: product.sku, price: product.price, mrp: product.mrp, concealed_part: selected }, "Master Bath", id, []);
assert.deepEqual(quoted.map((line) => line.product_id), ["trim", "selected-body"]);
assert.equal(product.concealed_part.product_id, "body");
const savedProduct = { ...product, concealed_part: selected };
const laterDefault = addProductAndConcealedPart([], savedProduct, undefined, "Master Bath", id, []);
assert.deepEqual(laterDefault.map((line) => line.product_id), ["trim", "selected-body"]);
// Exact sibling variants have independent associations, including explicit removal.
const sibling = { id: "trim-black", sku: "TRIM-BLACK", price: 9500, mrp: 10500 };
assert.deepEqual(addProductAndConcealedPart([], product, sibling, "Master Bath", id, []).map((line) => line.product_id), ["trim-black"]);
assert.equal(addProductAndConcealedPart([], product, { sku: product.sku, price: product.price, mrp: product.mrp, concealed_part: null }, "Master Bath", id, []).length, 1);
const batch = addProductAndConcealedPart([], { ...product, concealed_part: { ...selected, qty: 2 } }, undefined, "Master Bath", id, [], 4, "Bathroom wall");
assert.deepEqual(batch.map((line) => line.qty), [4, 8]);
assert.equal(batch[0].notes, "Bathroom wall");
assert.equal(batch[1].included_for_line_id, batch[0].id);
assert.equal(batch[1].included_qty_per_parent, 2);
const replaced = syncDefaultIncludedParts(batch, { ...batch[0], qty: 3 }, savedProduct, undefined, id);
assert.deepEqual(replaced.filter((line) => line.included_for_line_id === batch[0].id).map((line) => [line.product_id, line.qty]), [["selected-body", 3]]);
assert.equal(addProductAndConcealedPart([], product, undefined, "Master Bath", id, [], NaN).length, 0);

// Changing the saved link affects future additions, preserving previous lines.
const changedLink = addProductAndConcealedPart(once, savedProduct, undefined, "Master Bath", id, []);
assert.deepEqual(changedLink.filter((line) => !line.included_for_line_id).map((line) => line.qty), [1, 1]);
assert.deepEqual(changedLink.filter((line) => line.included_for_line_id).map((line) => line.product_id), ["body", "selected-body"]);
const changedPartPrice = addProductAndConcealedPart(once, { ...product, concealed_part: { ...product.concealed_part, unit_price: 5000 } }, undefined, "Master Bath", id, []);
assert.deepEqual(changedPartPrice.filter((line) => line.included_for_line_id).map((line) => line.unit_price), [4000, 5000]);

const cswWc = {
  id: "memoria-wc", sku: "5885B403H0101", name: "Memoria RIM-EX WC", price: 100180, mrp: 100180,
  category_id: "water-closets", images: [], specs: { default_included_parts: [{
    sku: "106-003H209", product_id: "memoria-cover", name: "Memoria seat cover", unit_price: 30430, mrp: 30430, qty: 1,
  }] },
};
const cswOnce = addProductAndConcealedPart([], cswWc, undefined, "Master Bath", id, []);
assert.deepEqual(cswOnce.map((line) => [line.product_id, line.qty, line.included_for_line_id != null]), [
  ["memoria-wc", 1, false], ["memoria-cover", 1, true],
]);
const cswTwice = addProductAndConcealedPart(cswOnce, cswWc, undefined, "Master Bath", id, []);
assert.equal(cswTwice.length, 2);
assert.deepEqual(cswTwice.map((line) => [line.product_id, line.qty]), [["memoria-wc", 2], ["memoria-cover", 2]]);
// Different quotation prices create separate parent lines. Included parts must
// follow the line that was just added, leaving the earlier line untouched.
const discounted = addProductAndConcealedPart(cswOnce, cswWc, {
  sku: cswWc.sku, price: 90000, mrp: cswWc.mrp,
}, "Master Bath", (value) => `${value}-discounted`, []);
const regularParent = discounted.find((line) => line.product_id === cswWc.id && line.unit_price === cswWc.price);
const discountedParent = discounted.find((line) => line.product_id === cswWc.id && line.unit_price === 90000);
assert.equal(regularParent.qty, 1);
assert.equal(discountedParent.qty, 1);
assert.deepEqual(discounted.filter((line) => line.included_for_line_id === regularParent.id).map((line) => line.qty), [1]);
assert.deepEqual(discounted.filter((line) => line.included_for_line_id === discountedParent.id).map((line) => line.qty), [1]);
const standaloneCover = {
  id: "memoria-cover", sku: "106-003H209", name: "Memoria seat cover",
  price: 30430, mrp: 30430, category_id: "seat-covers",
};
const withStandaloneCover = addProductAndConcealedPart(cswOnce, standaloneCover, undefined, "Master Bath", (value) => `${value}-standalone`, []);
assert.equal(withStandaloneCover.filter((line) => line.product_id === standaloneCover.id).length, 2);
assert.equal(withStandaloneCover.find((line) => line.included_for_line_id === cswOnce[0].id).qty, 1);
assert.equal(withStandaloneCover.find((line) => line.product_id === standaloneCover.id && !line.included_for_line_id).qty, 1);
// Custom descriptions survive the same add/quantity expansion as catalog lines.
const described = addProductAndConcealedPart([], { ...product, description: "Cut to customer dimensions" }, undefined, "Master Bath", id, []);
assert.equal(described[0].description, "Cut to customer dimensions");
const variantDescription = addProductAndConcealedPart([], { ...product, description: "Base specification" }, {
  sku: product.sku, price: product.price, mrp: product.mrp, description: "Exact variant specification",
}, "Master Bath", id, []);
assert.equal(variantDescription[0].description, "Exact variant specification");
console.log("quotation concealed-part and custom-description contract passed");

const essence = {
  id: "essence-wc", sku: "105536SH00",
  name: "Essence Toilet Wall-Hung Rimless without Seat Cover",
  price: 36270, mrp: 36270, category_id: "wc", finish: "White",
  specs: { default_included_parts: [{
    role: "seat_cover", sku: "39577001", product_id: "essence-seat",
    name: "Essence Toilet Seat Cover Soft Close", image: "https://fixture.test/white-seat.png",
    finish: "White", category_id: "wc", unit_price: 8730, mrp: 8730, qty: 1,
  }] },
};
const whitePhoto = "https://fixture.test/white-wc.png";
const [wc, cover] = addProductAndConcealedPart([], essence, undefined, "Master Bath", id, [whitePhoto], 3);
assert.deepEqual([wc, cover].map(line => [line.sku, line.qty, line.mrp, line.finish, line.image]), [
  ["105536SH00", 3, 36270, "White", whitePhoto],
  ["39577001", 3, 8730, "White", "https://fixture.test/white-seat.png"],
]);
assert.equal(cover.included_part_role, "seat_cover");
assert.equal(cover.included_for_line_id, wc.id);
assert.deepEqual(wcCombinations([wc, cover], { [wc.id]: { net: 108810 }, [cover.id]: { net: 26190 } })[wc.id], {
  cover, mrp: 135000, net: 135000,
});
const independent = { ...cover, id: "standalone-cover", included_for_line_id: null, included_part_role: null, qty: 9 };
const readded = addProductAndConcealedPart([wc, independent, cover], essence, undefined, "Master Bath", id, [whitePhoto]);
assert.deepEqual(readded.map(line => [line.id, line.qty]), [[wc.id, 4], [cover.id, 4], [independent.id, 9]]);
const includedInBox = { id: "matte-inclusive", sku: "MATTE-BUNDLED", price: 39999, mrp: 39999, finish: "Matte Black" };
assert.deepEqual(addProductAndConcealedPart([], essence, includedInBox, "Master Bath", id, []).map(line => line.sku), ["MATTE-BUNDLED"]);
const swapped = { ...wc, product_id: includedInBox.id, sku: includedInBox.sku };
assert.deepEqual(syncDefaultIncludedParts(
  [swapped, cover, independent], swapped, essence, includedInBox, id,
).map(line => line.id), [wc.id, independent.id]);
const comingSoon = { ...essence, specs: { ...essence.specs, availability: "Coming Soon" } };
assert.equal(addProductAndConcealedPart([], comingSoon, undefined, "Master Bath", id, [whitePhoto])[0].availability, "Coming Soon");
assert.equal(catalogAvailability(comingSoon, includedInBox), null);
console.log("GROHE WC combination identity, exact sibling safety, images, availability and prices passed");

const chrome = { ...product, concealed_part_options: [{ ...selected, finish: "Chrome", category_id: "parts" }] };
const graphite = {
  ...sibling, concealed_part_options: [
    { ...selected, product_id: "option-one", sku: "ACC-1", unit_price: 2500 },
    { ...selected, product_id: "option-two", sku: "ACC-2", unit_price: 4000 },
  ],
};
const addAccessory = (lines, variant, selection) => addProductAndConcealedPart(
  lines, chrome, variant, "Master Bath", id, [], 2, undefined, selection ? [selection] : undefined,
);
const single = addAccessory([], undefined);
assert.deepEqual(single.map(line => [line.sku, line.qty]), [["TRIM-1", 2], ["BODY-2", 2]]);
assert.equal(single[1].category_id, "parts");
assert.equal(single[1].finish, "Chrome");
assert.equal(addAccessory(single, graphite), single, "Alternatives require an explicit selection");
assert.equal(addAccessory(single, graphite, "unrelated"), single);
const alternative = addAccessory([], graphite, "option-two");
assert.deepEqual(alternative.map(line => [line.sku, line.qty]), [["TRIM-BLACK", 2], ["ACC-2", 2]]);
assert.equal(alternative.reduce((sum, line) => sum + line.qty * line.unit_price, 0), 27000);
const reselected = addAccessory(alternative, graphite, "option-two");
assert.deepEqual(reselected.map(line => [line.sku, line.qty]), [["TRIM-BLACK", 4], ["ACC-2", 4]]);
const different = addAccessory(reselected, graphite, "option-one");
assert.deepEqual(different.map(line => [line.sku, line.qty]), [["TRIM-BLACK", 4], ["ACC-2", 4], ["TRIM-BLACK", 2], ["ACC-1", 2]]);
assert.equal(addAccessory(single, { ...graphite, must_buy_unresolved: ["MISSING"] }, "option-two"), single);

const groupedListing = {
  ...chrome, listing_id: "mixer-and-cover", must_buy_groups: [
    { label: "Concealed body", skus: [selected.sku], options: [selected], unresolved: [] },
    { label: "Cover plate", skus: ["ACC-1", "ACC-2", "MISSING"], options: graphite.concealed_part_options, unresolved: ["MISSING"] },
  ],
};
const addGrouped = (variant, picks) => addProductAndConcealedPart([], groupedListing, variant, "Master Bath", id, [], 3, undefined, picks);
assert.deepEqual(addGrouped(undefined, ["option-two"]).map(line => [line.sku, line.qty]), [["TRIM-1", 3], ["BODY-2", 3], ["ACC-2", 3]]);
assert.deepEqual(addGrouped(undefined), []);
assert.deepEqual(addGrouped({ ...groupedListing, listing_id: "concealed-only", must_buy_groups: groupedListing.must_buy_groups.slice(0, 1) }).map(line => line.sku), ["TRIM-1", "BODY-2"]);
assert.deepEqual(addGrouped({ ...groupedListing, listing_id: "unavailable", must_buy_groups: [{ label: "Cover plate", skus: ["MISSING"], options: [], unresolved: ["MISSING"] }] }), []);
console.log("Required accessory selection, exact finish, quantities, totals, and missing code checks passed");
