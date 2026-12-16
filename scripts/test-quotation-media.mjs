import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { quotationGridColumns } from "../src/components/quotation/helpers/responsive.ts";
import { productImageList, quotationProductImages, resolveVariantImages } from "../src/components/quotation/helpers/media.ts";

// Phones retain two touch-friendly columns. Tablet picker widths use the
// available space to keep five complete choices in the first row.
assert.equal(quotationGridColumns(280), 2);
assert.equal(quotationGridColumns(320), 2);
assert.equal(quotationGridColumns(375), 2);
assert.equal(quotationGridColumns(390), 2);
assert.equal(quotationGridColumns(430), 2);
assert.equal(quotationGridColumns(479), 2);
assert.equal(quotationGridColumns(480), 3);
assert.equal(quotationGridColumns(575), 3);
assert.equal(quotationGridColumns(576), 4);
assert.equal(quotationGridColumns(640), 4);
assert.equal(quotationGridColumns(719), 4);
assert.equal(quotationGridColumns(720), 5);
assert.equal(quotationGridColumns(768), 5);
assert.equal(quotationGridColumns(800), 5);
assert.equal(quotationGridColumns(810), 5);
assert.equal(quotationGridColumns(1040), 5);
assert.equal(quotationGridColumns(1920), 5);
assert.equal(quotationGridColumns(600, true), 4);
assert.equal(quotationGridColumns(279), 1);
assert.deepEqual(productImageList({
  hero_image_url: "hero",
  gallery: [{ url: "gallery" }, { url: "hero" }],
  images: ["legacy", "gallery"],
}), ["hero", "gallery", "legacy"]);
assert.deepEqual(productImageList({
  hero_image_url: "thumbnail",
  family_key: "omega",
  gallery: [
    { url: "thumbnail", family_key: "omega", quality: "poor", width: 103, height: 162, is_primary: true },
    { url: "wrong-family", family_key: "sigma", quality: "acceptable", width: 365, height: 547 },
  ],
  images: [],
}), ["thumbnail", "wrong-family"]);
assert.deepEqual(productImageList({
  hero_image_url: "thumbnail",
  family_key: "omega",
  gallery: [
    { url: "thumbnail", family_key: "omega", quality: "poor", width: 103, height: 162, is_primary: true },
    { url: "original", family_key: "omega", quality: "acceptable", width: 365, height: 547 },
  ],
  images: [],
}), ["original", "thumbnail"]);
assert.deepEqual(productImageList({
  hero_image_url: "pdf-image",
  gallery: [
    { url: "older-photo", quality: "excellent", width: 1200, height: 900 },
    { url: "pdf-image", quality: "poor", width: 100, height: 75, catalogue_image: true },
  ],
  images: [],
}), ["pdf-image", "older-photo"]);
const chromeBase = {
  id: "chrome", sku: "CHROME", hero_image_url: "chrome-hero", gallery: [{ url: "chrome-hero" }], images: ["chrome-hero"],
  variants: [{ sku: "BROWN-RED", image: "brown-red-hero", mrp: 1, price: 1 }],
};
assert.deepEqual(resolveVariantImages(chromeBase, chromeBase.variants[0]), {
  images: ["brown-red-hero"], isFallback: false,
});
assert.deepEqual(resolveVariantImages(chromeBase, { ...chromeBase.variants[0], image: null }), {
  images: ["chrome-hero"], isFallback: true,
});
assert.deepEqual(quotationProductImages(chromeBase, { ...chromeBase.variants[0], image: null }), []);
assert.deepEqual(quotationProductImages(chromeBase, { ...chromeBase.variants[0], image_candidates: ["brown-red-gallery"] }), ["brown-red-hero", "brown-red-gallery"]);
assert.deepEqual(quotationProductImages(chromeBase, { sku: "CHROME", image: null }), ["chrome-hero"]);

const tile = {
  id: "tile-nova", sku: "NOVA", images: ["legacy-room"], hero_image_url: "legacy-room",
  product_image_urls: ["nova-swatch", "approved-alternate"],
  variants: [{ id: "tile-glossy", sku: "GLOSSY", image: "glossy-swatch", product_image_is_fallback: true }],
};
assert.deepEqual(productImageList(tile), ["nova-swatch", "approved-alternate"]);
assert.deepEqual(productImageList({ ...tile, product_image_urls: [] }), []);
assert.deepEqual(resolveVariantImages(tile, tile.variants[0]), { images: ["glossy-swatch"], isFallback: true });
assert.deepEqual(resolveVariantImages(tile, { ...tile.variants[0], image: null }), { images: [], isFallback: true });

// Keep this zero-config Node contract free of app-runtime imports. Importing
// tilePresentation used its @/ alias, which Node's strip-types runner cannot
// resolve and caused the quotation-media release gate to fail before running
// a single assertion.
const productImageSource = readFileSync(new URL("../src/components/ProductImage.tsx", import.meta.url), "utf8");
assert.match(productImageSource, /storage\/v1\/render\/image\/public/);
assert.match(productImageSource, /resize=contain/);
assert.match(productImageSource, /requestedWidth <= 1600 \? 1600 : 2048/);
assert.match(productImageSource, /const quality = width >= 1024 \? 90 : 85/);
assert.doesNotMatch(productImageSource, /resize=fill/);
assert.doesNotMatch(productImageSource, /scaleX:\s*-1/);
assert.doesNotMatch(productImageSource, /rotate:\s*rotation/);
assert.match(productImageSource, /contentFit=\{contentFit\}/);
assert.match(productImageSource, /preferOriginal/);

// Tile document frames are horizontal, but source media must remain upright
// and fully visible instead of being mirrored, rotated, or cropped.
const tilesDocBuilderSource = readFileSync(new URL("../src/components/tiles/TilesDocBuilder.tsx", import.meta.url), "utf8");
assert.match(tilesDocBuilderSource, /function TileImageCell\(\{ uri, sku \}/);
assert.match(tilesDocBuilderSource, /contentFit="contain"/);
assert.doesNotMatch(tilesDocBuilderSource, /forceLandscape|tileNeedsLandscapeRotation|rotation=\{/);
const lineRowSource = readFileSync(new URL("../src/components/quotation/canvas/LineRow.tsx", import.meta.url), "utf8");
assert.doesNotMatch(lineRowSource, /<ProductImage source=\{l\.image\} mirror/);
assert.match(lineRowSource, /line-move-up-\$\{line\.id\}/);
assert.match(lineRowSource, /line-move-down-\$\{line\.id\}/);
assert.match(tilesDocBuilderSource, /This product has no image\. Add a product image before including it in a tile selection\./);
assert.match(tilesDocBuilderSource, /Every selected tile needs a product image before generating the PDF\./);
// Mobile and tablet use the same authorized download callback through the
// primary action or the More menu, depending on the quotation stage.
assert.match(tilesDocBuilderSource, /label: "Download PDF", icon: "download" as const, onPress: doc\.generatePdf/);
assert.match(tilesDocBuilderSource, /testID: "tiles-mobile-download-pdf"/);
const tilesStageSource = readFileSync(new URL("../src/components/tiles/tilesStage.ts", import.meta.url), "utf8");
assert.match(tilesStageSource, /if \(docType === "tiles_selection"\) return false/);

const builderSource = readFileSync(new URL("../src/components/quotation/context/BuilderContext.tsx", import.meta.url), "utf8");
const concealedPartSource = readFileSync(new URL("../src/components/quotation/helpers/concealedParts.ts", import.meta.url), "utf8");
const catalogServiceSource = readFileSync(new URL("../src/services/catalogService.ts", import.meta.url), "utf8");
assert.ok(builderSource.includes('api.get<Customer[]>("/customers", { ...request, cacheMs: 0 })'), "customer bootstrap must bypass the cache after deletion");
assert.match(builderSource, /catalogReferences\.categories<Category\[\]>\(null, request\)/);
assert.match(builderSource, /catalogReferences\.brands<Brand\[\]>\(request\)/);
for (const endpoint of ["/products/recent", "/products/frequent", "/quotations/recent?limit=10", "/referrers"]) {
  assert.ok(builderSource.includes(endpoint), `missing lazy quotation request: ${endpoint}`);
}
assert.match(builderSource, /q\.trim\(\) \? 300 : 0/);
assert.match(builderSource, /loadMoreController\.current\?\.abort\(\)/);
assert.match(catalogServiceSource, /signal\?: AbortSignal/);
assert.match(builderSource, /retryReferenceData/);
assert.match(builderSource, /controller\.abort\(\)/);
// A picker card represents a family, but a selected swatch must be persisted
// as its own SKU/product so the saved quotation and PDF resolve its own media.
assert.match(builderSource, /addProductAndConcealedPart\(/);
assert.match(concealedPartSource, /const productId = variant\?\.id \|\| product\.id/);
assert.match(concealedPartSource, /image: photoUrls\[0\] \?\? null, image_candidates: photoUrls\.slice\(1\)/);
assert.match(builderSource, /const selectedProductId = variant\?\.id \?\? target\.id/);
assert.match(builderSource, /const photos = quotationProductImages\(target, variant\)/);
const assistantSource = readFileSync(new URL("../src/components/quotation/panes/AssistantPane.tsx", import.meta.url), "utf8");
assert.match(assistantSource, /quotationLineImages\(focusedLine\)/);
assert.match(assistantSource, /height: 148/);

console.log("Quotation media/layout helpers passed");
