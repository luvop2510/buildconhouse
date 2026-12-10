import assert from 'node:assert/strict';
import test from 'node:test';
import { clearsManualTileTotal, savedTileUnitRate, tileAreaForBoxes, tileBoxesForArea, tileLineTotal, tileQuotationBoxRate, tileRateWithoutCoverage } from '../src/components/tiles/tilePriceEdits.ts';

test('price and quantity changes invalidate a manually entered total', () => {
  for (const key of ['offerRate', 'rateSqft', 'rateBox', 'boxSqft', 'totalBox', 'quantityUnit']) {
    assert.equal(clearsManualTileTotal({ [key]: '20' }), true, key);
  }
  assert.equal(clearsManualTileTotal({ area: 'Kitchen' }), false);
  assert.equal(clearsManualTileTotal({ total: '100' }), false);
});

test('clearing an offer before typing retains legacy conversion', () => {
  const original = { offerRate: '100', rateSqft: '100', rateBox: '1000', boxSqft: '', totalBox: '2', total: '', totalEdited: false, quantityUnit: 'Box', priceBasis: 'sqft', inferredCoverage: 10 };
  const cleared = { ...original, offerRate: '', rateBox: tileRateWithoutCoverage(original, '') };
  const typed = { ...cleared, offerRate: '120', rateBox: tileRateWithoutCoverage(cleared, '120') };
  assert.equal(tileLineTotal(typed), 2400);
});

test('offer edits recalculate totals for boxed, box-priced and piece products', () => {
  const row = { offerRate: '100', rateSqft: '100', rateBox: '1000', boxSqft: '10', totalBox: '2', total: '9000', totalEdited: true, quantityUnit: 'Box', priceBasis: 'sqft' };
  assert.equal(tileLineTotal(row), 9000);
  const patch = { offerRate: '120' };
  const edited = { ...row, ...patch, totalEdited: !clearsManualTileTotal(patch) };
  assert.equal(tileLineTotal(edited), 2400);
  assert.equal(tileLineTotal({ ...edited, boxSqft: '', rateBox: tileRateWithoutCoverage(row, '120') }), 2400);
  assert.equal(tileLineTotal({ ...edited, priceBasis: 'box', rateBox: '120' }), 240);
  assert.equal(tileLineTotal({ ...edited, quantityUnit: 'Pieces', priceBasis: 'piece', rateBox: '120' }), 240);
});

test('quotation box rate uses the offer and packaging of the price unit', () => {
  const row = { offerRate: '120', rateSqft: '150', rateBox: '', boxSqft: '16', totalBox: '5', total: '', totalEdited: false, quantityUnit: 'Box', priceBasis: 'sqft' };
  assert.equal(tileQuotationBoxRate(row), 1920);
  assert.equal(tileLineTotal(row), 9600);
  assert.equal(tileQuotationBoxRate({ ...row, boxSqft: '8.5' }), 1020);
  assert.equal(tileQuotationBoxRate({ ...row, quantityUnit: 'Pieces', priceBasis: 'piece', pcsBox: '2' }), 240);
  assert.equal(tileQuotationBoxRate({ ...row, priceBasis: 'box', offerRate: '900' }), 900);
  assert.equal(tileQuotationBoxRate({ ...row, priceBasis: 'box', offerRate: '', savedUnitRate: savedTileUnitRate({ unit_price: 0, rate_box: 900 }) }), 0);
  const saved = { ...row, savedUnitRate: savedTileUnitRate({ rate_box: 1700 }), savedLineTotal: 8000 };
  assert.equal(tileQuotationBoxRate(saved), 1920);
  assert.equal(tileLineTotal(saved), 8000);
});

test('direct square-foot offers bill actual area and box conversions round up', () => {
  const row = { offerRate: '220', rateSqft: '230', rateBox: '', boxSqft: '', totalBox: '12.5', total: '', totalEdited: false, quantityUnit: 'Sq. Ft.', priceBasis: 'sqft' };
  assert.equal(tileLineTotal(row), 2750);
  assert.equal(tileQuotationBoxRate(row), null);
  const boxes = tileBoxesForArea(12.5, 4);
  assert.equal(boxes, 4);
  assert.equal(tileLineTotal({ ...row, quantityUnit: 'Box', totalBox: String(boxes), boxSqft: '4' }), 3520);
  assert.equal(tileBoxesForArea(0.9, 0.3), 3);
});

test('Granoland prices use the workbook coverage in either billing unit', () => {
  const row = { offerRate: '85', rateSqft: '85', rateBox: '', boxSqft: '15.5', pcsBox: '2', total: '', totalEdited: false, priceBasis: 'sqft' };
  for (const [quantity, quantityUnit, expected] of [[1, 'Box', 1317.5], [2, 'Box', 2635], [5, 'Box', 6587.5], [100, 'Sq. Ft.', 8500]]) {
    const quotationLine = { ...row, quantityUnit, totalBox: String(quantity) };
    assert.equal(tileQuotationBoxRate(quotationLine), 1317.5);
    assert.equal(tileLineTotal(quotationLine), expected);
  }
  assert.equal(tileAreaForBoxes(2, 15.5), 31);
  assert.equal(tileAreaForBoxes(3, 0.3), 0.9);
  assert.equal(tileBoxesForArea(100, 15.5), 7);
});
