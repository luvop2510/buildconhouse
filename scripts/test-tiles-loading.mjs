import assert from 'node:assert/strict';
import './test-builder-deletion-refresh.mjs';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const referrerExports = {};
vm.runInNewContext(ts.transpileModule(readFileSync(new URL('../src/utils/referrer.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports: referrerExports });
const tileQuantityExports = {}, tilePriceExports = {};
for (const [path, exports] of [['../src/components/tiles/tileQuantityUnit.ts', tileQuantityExports], ['../src/components/tiles/tilePriceEdits.ts', tilePriceExports]]) {
  vm.runInNewContext(ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, { exports });
}
const autosaveExports = {};
vm.runInNewContext(ts.transpileModule(readFileSync(new URL('../src/components/quotation/helpers/autosave.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports: autosaveExports });

test('Tiles Quotation converts the offer using its saved package without using the billed unit rate', () => {
  const { tileQuotationBoxRate, tileUnitRate } = tilePriceExports;
  const squareFoot = { priceBasis: 'sqft', offerRate: '120', rateSqft: '140', boxSqft: '16', pcsBox: '4',
    savedUnitRate: 1700, quantityUnit: 'Box' };
  assert.equal(tileQuotationBoxRate(squareFoot), 1920);
  assert.equal(tileUnitRate(squareFoot), 1700);
  assert.equal(tileQuotationBoxRate({ ...squareFoot, quantityUnit: 'Sq. Ft.', offerRate: '125' }), 2000);
  assert.equal(tileQuotationBoxRate({ ...squareFoot, boxSqft: '' }), null);
  const perPiece = { ...squareFoot, priceBasis: 'piece', quantityUnit: 'Pieces', offerRate: '175', savedUnitRate: 175 };
  assert.equal(tileQuotationBoxRate(perPiece), 700);
  assert.equal(tileQuotationBoxRate({ ...perPiece, offerRate: '', pcsBox: '4' }), 700);
  assert.equal(tileQuotationBoxRate({ ...perPiece, offerRate: '', quantityUnit: 'Box' }), null);
  assert.equal(tileQuotationBoxRate({ ...perPiece, pcsBox: '4.5' }), null);
  assert.equal(tileQuotationBoxRate({ ...perPiece, offerRate: '0' }), 0);
  assert.equal(tileQuotationBoxRate({ ...perPiece, offerRate: '2.675', pcsBox: '3' }), 8.03);
});

const source = readFileSync(new URL('../app/(admin)/tiles/index.tsx', import.meta.url), 'utf8');
const marker = '  return (\n    <SafeAreaView';
assert.ok(source.includes(marker));
const compiled = ts.transpileModule(source.replace(marker, '  return { documents, docs, loading, selectedLoading, loadErrors, load, pages, pageErrors, loadMore, searching, query, setSearch, setDocumentType, setDeleteTarget, deleteDocument, deleteError, deleting };\n' + marker), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function screen({ canDelete = true } = {}) {
  const hooks = [], effects = [], requests = [], timers = new Map();
  let nextTimer = 0;
  let index = 0, dirty = false, state, ready = false, completed = false, actor = 'owner';
  const same = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const react = {
    useState(initial) { const slot = index++; hooks[slot] ||= { value: typeof initial === 'function' ? initial() : initial }; return [hooks[slot].value, value => { const next = typeof value === 'function' ? value(hooks[slot].value) : value; if (!Object.is(next, hooks[slot].value)) { hooks[slot].value = next; dirty = true; } }]; },
    useRef(initial) { return hooks[index++] ||= { current: initial }; },
    useCallback(callback, deps) { const slot = index++; if (!same(hooks[slot]?.deps, deps)) hooks[slot] = { value: callback, deps }; return hooks[slot].value; },
    useEffect(callback, deps) { const slot = index++; if (!same(hooks[slot]?.deps, deps)) { const cleanup = hooks[slot]?.cleanup; hooks[slot] = { deps }; effects.push(() => { cleanup?.(); hooks[slot].cleanup = callback(); }); } },
  };
  const focus = callback => { const slot = index++; if (hooks[slot]?.callback !== callback) { const cleanup = hooks[slot]?.cleanup; hooks[slot] = { callback }; effects.push(() => { cleanup?.(); hooks[slot].cleanup = callback(); }); } };
  const modules = {
    react, 'react/jsx-runtime': { jsx: () => null },
    'react-native': { StyleSheet: { create: value => value } },
    'expo-router': { useRouter: () => ({}), useLocalSearchParams: () => ({ view: completed ? 'completed' : 'pending' }), useFocusEffect: focus },
    '@/src/state/auth': { useAuth: () => ({ staff: { id: actor, role: 'owner' } }) },
    '@/src/hooks/use-permissions': { useActionAccess: () => canDelete },
    '@/src/constants/roles': { canManageDestructiveData: () => true },
    '@/src/hooks/use-floor-access': { useRequireFloorAccessState: () => ({ ready }) },
    '@/src/design/responsive': { useBp: () => ({}) },
    '@/src/theme/tokens': { colors: {}, radius: {}, spacing: {}, type: {} },
    '@/src/utils/filters': { filterValues: value => value === 'all' ? [] : [value] },
    '@/src/api/client': { api: { get: (url, options) => { const pending = deferred(); requests.push({ ...pending, method: 'GET', url, options }); return pending.promise; }, delete: (url, options) => { const pending = deferred(); requests.push({ ...pending, method: 'DELETE', url, options }); return pending.promise; } } },
  };
  const exports = {};
  vm.runInNewContext(compiled, { exports, require: id => modules[id] || {}, AbortController,
    setTimeout: callback => { const id = ++nextTimer; timers.set(id, callback); return id; }, clearTimeout: id => timers.delete(id) });
  const render = () => { index = 0; dirty = false; state = exports.default(); while (effects.length) effects.shift()(); return state; };
  return { requests, render, get state() { return state; }, ready(value) { ready = value; render(); }, actor(value) { actor = value; render(); }, completed(value) { completed = value; render(); },
    search(value) { state.setSearch(value); render(); }, flushSearch() { const callbacks = [...timers.values()]; timers.clear(); callbacks.forEach(callback => callback()); if (dirty) render(); },
    async settle() { for (let pass = 0; pass < 12; pass++) { await Promise.resolve(); if (dirty) render(); } } };
}

test('Ground account change cancels old reads even when floor readiness stays true', async () => {
  const fixture = screen(); fixture.render(); fixture.ready(true);
  const oldLoad = fixture.state.load;
  fixture.actor('another-worker');
  assert.equal(fixture.requests.length, 4);
  assert.equal(fixture.requests[0].options.signal.aborted, true);
  await oldLoad(); assert.equal(fixture.requests.length, 4);
  fixture.requests[2].resolve([]); fixture.requests[3].resolve([{ id: 'current-account' }]); await fixture.settle();
  fixture.requests[0].resolve([{ id: 'old-account-selection' }]); fixture.requests[1].resolve([{ id: 'old-account-quotation' }]); await fixture.settle();
  assert.equal(fixture.state.documents.tiles_quotation[0].id, 'current-account');
  assert.equal(fixture.state.documents.tiles_selection.length, 0);
});

test('Ground Floor list waits for access, publishes quotation before selection settles, and preserves it after selection failure/retry', async () => {
  const fixture = screen(); fixture.render(); assert.equal(fixture.requests.length, 0);
  fixture.ready(true); assert.equal(fixture.requests.length, 2);
  fixture.requests[1].resolve([{ id: 'quote', doc_type: 'tiles_quotation', updated_at: '2026-10-16' }]); await fixture.settle();
  assert.equal(fixture.state.documents.tiles_quotation[0].id, 'quote');
  fixture.requests[0].reject({ detail: 'Selection unavailable' }); await fixture.settle();
  assert.equal(fixture.state.loadErrors.tiles_selection, 'Selection unavailable');
  assert.equal(fixture.state.documents.tiles_quotation[0].id, 'quote');
  const retry = fixture.state.load(); assert.equal(fixture.state.documents.tiles_quotation[0].id, 'quote');
  fixture.requests[2].resolve([{ id: 'selection' }]); fixture.requests[3].resolve([{ id: 'quote' }]); await retry; await fixture.settle();
  assert.equal(fixture.state.documents.tiles_selection[0].id, 'selection');
  assert.equal(Object.keys(fixture.state.loadErrors).length, 0);
  assert.ok(fixture.requests.every(request => request.options.floorId === 'ground-floor'));
});

test('old lifecycle/floor callbacks cannot overwrite new documents or start retained requests', async () => {
  const fixture = screen(); fixture.render(); fixture.ready(true);
  const oldLoad = fixture.state.load;
  fixture.completed(true); assert.equal(fixture.requests.length, 4);
  await oldLoad(); assert.equal(fixture.requests.length, 4);
  fixture.requests[2].resolve([]); fixture.requests[3].resolve([{ id: 'completed' }]); await fixture.settle();
  fixture.requests[0].resolve([{ id: 'old-selection' }]); fixture.requests[1].reject({ detail: 'Old failure' }); await fixture.settle();
  assert.equal(fixture.state.documents.tiles_quotation[0].id, 'completed');
  assert.equal(Object.keys(fixture.state.loadErrors).length, 0);
  fixture.ready(false); await oldLoad(); assert.equal(fixture.requests.length, 4);
});

test('Ground list reads 30 summary documents per type and pages beyond the first hundred without duplicate taps', async () => {
  const fixture = screen(); fixture.render(); fixture.ready(true);
  const rows = (start, count) => Array.from({ length: count }, (_, i) => ({ id: `q-${start + i}`, doc_type: 'tiles_quotation' }));
  fixture.requests[0].resolve([]); fixture.requests[1].resolve(rows(0, 31)); await fixture.settle();
  assert.equal(fixture.state.documents.tiles_quotation.length, 30);
  assert.equal(fixture.state.pages.tiles_quotation.skip, 30);
  assert.equal(fixture.state.pages.tiles_quotation.hasMore, true);
  assert.ok(fixture.requests[1].url.includes('summary=true'));
  for (const start of [30, 60, 90]) {
    const page = fixture.state.loadMore('tiles_quotation');
    void fixture.state.loadMore('tiles_quotation');
    const request = fixture.requests.at(-1);
    assert.ok(request.url.includes(`skip=${start}&limit=31`));
    request.resolve(rows(start, 31)); await page; await fixture.settle();
  }
  assert.equal(fixture.requests.length, 5);
  assert.equal(fixture.state.documents.tiles_quotation.length, 120);
  const page = fixture.state.loadMore('tiles_quotation');
  fixture.requests.at(-1).resolve(rows(120, 1)); await page; await fixture.settle();
  assert.equal(fixture.state.documents.tiles_quotation.at(-1).id, 'q-120');
  assert.equal(fixture.state.pages.tiles_quotation.hasMore, false);
});

test('Ground page failure keeps loaded documents and retries only the same page', async () => {
  const fixture = screen(); fixture.render(); fixture.ready(true);
  fixture.requests[0].resolve([]); fixture.requests[1].resolve(Array.from({ length: 31 }, (_, i) => ({ id: `q-${i}`, doc_type: 'tiles_quotation' }))); await fixture.settle();
  const first = fixture.state.loadMore('tiles_quotation');
  fixture.requests[2].reject({ detail: 'Page unavailable' }); await first; await fixture.settle();
  assert.equal(fixture.state.documents.tiles_quotation.length, 30);
  assert.equal(fixture.state.pageErrors.tiles_quotation, 'Page unavailable');
  const retry = fixture.state.loadMore('tiles_quotation');
  assert.equal(fixture.requests[3].url, fixture.requests[2].url);
  fixture.requests[3].resolve([{ id: 'q-30', doc_type: 'tiles_quotation' }]); await retry; await fixture.settle();
  assert.equal(fixture.state.documents.tiles_quotation.length, 31);
  assert.equal(fixture.state.pageErrors.tiles_quotation, undefined);
});

test('Ground search queries all records, hides stale matches and cancels obsolete page callbacks', async () => {
  const fixture = screen(); fixture.render(); fixture.ready(true);
  fixture.requests[0].resolve([]); fixture.requests[1].resolve(Array.from({ length: 31 }, (_, i) => ({ id: `old-${i}`, doc_type: 'tiles_quotation' }))); await fixture.settle();
  const oldMore = fixture.state.loadMore;
  const pendingPage = fixture.state.loadMore('tiles_quotation');
  fixture.search('Customer [120].*');
  assert.equal(fixture.state.searching, true);
  assert.equal(fixture.state.docs, null, 'Results from the previous term must not masquerade as current results');
  fixture.flushSearch(); await fixture.settle();
  assert.equal(fixture.requests.length, 5);
  assert.equal(fixture.requests[2].options.signal.aborted, true);
  assert.ok(fixture.requests[4].url.includes(`q=${encodeURIComponent('Customer [120].*')}&skip=0&limit=31`));
  fixture.requests[3].resolve([]); fixture.requests[4].resolve([{ id: 'matching-120', doc_type: 'tiles_quotation' }]); await fixture.settle();
  fixture.requests[2].resolve([{ id: 'stale', doc_type: 'tiles_quotation' }]); await pendingPage; await fixture.settle();
  assert.deepEqual(Array.from(fixture.state.docs, row => row.id), ['matching-120']);
  await oldMore('tiles_quotation'); assert.equal(fixture.requests.length, 5);
});

const builderSource = readFileSync(new URL('../src/components/tiles/TilesDocBuilder.tsx', import.meta.url), 'utf8');
const builderCompiled = ts.transpileModule(builderSource.replace('function useTilesDoc(', 'export function useTilesDoc(').replace('function CustomerNameField(', 'export function CustomerNameField('), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
function builder({ drafts = new Map(), accountId = 'owner', docType = 'tiles_quotation', initialParams = {} } = {}) {
  const hooks = [], effects = [], requests = [], timers = new Map(), parameterUpdates = [];
  let index = 0, dirty = false, state, params = initialParams, nextTimer = 1;
  const same = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const react = {
    useState(initial) { const slot = index++; hooks[slot] ||= { value: typeof initial === 'function' ? initial() : initial }; return [hooks[slot].value, value => { const next = typeof value === 'function' ? value(hooks[slot].value) : value; if (!Object.is(next, hooks[slot].value)) { hooks[slot].value = next; dirty = true; } }]; },
    useRef(initial) { return hooks[index++] ||= { current: initial }; },
    useCallback(callback, deps) { const slot = index++; if (!same(hooks[slot]?.deps, deps)) hooks[slot] = { value: callback, deps }; return hooks[slot].value; },
    useMemo(callback, deps) { const slot = index++; if (!same(hooks[slot]?.deps, deps)) hooks[slot] = { value: callback(), deps }; return hooks[slot].value; },
    useEffect(callback, deps) { const slot = index++; if (!same(hooks[slot]?.deps, deps)) { const cleanup = hooks[slot]?.cleanup; hooks[slot] = { deps }; effects.push(() => { cleanup?.(); hooks[slot].cleanup = callback(); }); } },
  };
  const request = method => (url, payload, options) => { const pending = deferred(); requests.push({ ...pending, method, url, payload, options }); return pending.promise; };
  const router = { setParams(value) { parameterUpdates.push(value); params = { ...params, ...value }; dirty = true; }, replace() {}, push() {} };
  const modules = {
    '@/src/utils/referrer': referrerExports,
    '@/src/state/auth': { useAuth: () => ({ staff: { id: accountId, role: 'owner' } }) },
    'expo-crypto': { randomUUID: () => '11111111-1111-4111-8111-111111111111' },
    '@/src/components/quotation/helpers/draftStorage': { builderDraftEpoch: () => 0 },
    './tileDraftStorage': {
      readTileDraft: async (account, type, id) => drafts.get(JSON.stringify([account, type, id])) || null,
      writeTileDraft: async draft => { drafts.set(JSON.stringify([draft.accountId, draft.docType, draft.routeId]), JSON.parse(JSON.stringify(draft))); },
      removeTileDraft: async (account, type, id) => { drafts.delete(JSON.stringify([account, type, id])); },
      tileDraftMatchesServer: (draft, server) => draft.documentId === server.id && !!draft.serverSavedAt && draft.serverSavedAt === server.updated_at && !['ordered', 'cancelled'].includes(server.status),
    },
    react, 'react-native': { StyleSheet: { create: value => value }, Platform: { OS: 'web' } },
    'expo-router': { useRouter: () => router, useLocalSearchParams: () => params },
    '@/src/api/client': { api: {
      get: (url, options) => {
        if (url === '/customers') return Promise.resolve([]);
        if (/^\/quotations\/[^/]+\/completion$/.test(url)) return Promise.resolve({ purchase_completion_status: 'pending' });
        return request('GET')(url, undefined, options);
      },
      post: request('POST'), patch: request('PATCH'), delete: (url, options) => request('DELETE')(url, undefined, options),
    } },
    '@/src/components/Toast': { toast: { error() {}, show() {}, success() {} } },
    '@/src/components/quotation/helpers/autosave': autosaveExports,
    '@/src/components/quotation/helpers/media': { productImageList: product => product.product_image_urls ?? product.images ?? [] },
    '@/src/components/quotation/helpers/totals': { computeQuotationTotals: () => ({ subtotal: 0, grandTotal: 0, transportation: 0 }) },
    '@/src/theme/tokens': { font: {}, colors: {}, radius: {}, spacing: {}, type: new Proxy({}, { get: () => ({}) }) },
    '@/src/constants/floors': { TILES_FLOOR_ID: 'ground-floor' },
    './tilePresentation': { TILE_IMAGE_ASPECT_RATIO: 1.6 },
    './tileQuantityUnit': tileQuantityExports,
    './tilePriceEdits': tilePriceExports,
    './tilesStage': { tilesStage: () => ({}), nextTilesAction: () => null, canPlaceOrder: () => false, normalizeTilesStatus: value => value },
  };
  const exports = {};
  vm.runInNewContext(builderCompiled, { exports, require: id => modules[id] || {}, AbortController, setTimeout: callback => { const id = nextTimer++; timers.set(id, callback); return id; }, clearTimeout: id => timers.delete(id) });
  const render = () => { index = 0; dirty = false; state = exports.useTilesDoc(docType); while (effects.length) effects.shift()(); return state; };
  return { drafts, requests, parameterUpdates, render, navigate(id) { params = { id }; render(); }, unmount() { for (const hook of hooks) hook.cleanup?.(); }, get state() { return state; }, async settle() { for (let pass = 0; pass < 40; pass++) { await Promise.resolve(); if (dirty) render(); } }, fireAutosave() { const callbacks = [...timers.values()]; timers.clear(); callbacks.forEach(callback => callback()); } };
}

test('first tile autosave keeps newer draft edits when the created id updates the route', async () => {
  const fixture = builder(); fixture.render();
  fixture.state.pickCustomer({ id: 'customer', name: 'Original customer', phone: '123' });
  fixture.state.setHeaderField('address', 'Original address'); await fixture.settle();
  fixture.fireAutosave(); await fixture.settle();
  const create = fixture.requests.find(request => request.method === 'POST');
  assert.ok(create); assert.equal(create.url, '/quotations');
  assert.equal(create.payload.address_snapshot, 'Original address');
  fixture.state.setHeaderField('address', 'New address typed during save'); await fixture.settle();
  create.resolve({ id: 'self-created', number: 'TQ-001' }); await fixture.settle();
  fixture.requests.find(request => request.method === 'PATCH').resolve({ updated_at: '2026-10-27T01:00:00Z' }); await fixture.settle();
  assert.equal(fixture.state.header.address, 'New address typed during save');
  assert.ok(['idle', 'local'].includes(fixture.state.saveState), 'Acknowledging an older revision must not claim newer edits are saved');
  assert.equal(fixture.requests.filter(request => request.method === 'GET').length, 0, 'Own id transition must not restore the older server snapshot');
  fixture.fireAutosave(); await fixture.settle();
  const patch = fixture.requests.filter(request => request.method === 'PATCH').at(-1);
  assert.equal(patch.url, '/quotations/self-created');
  assert.equal(patch.payload.address_snapshot, 'New address typed during save');
  assert.equal(patch.options.floorId, 'ground-floor');
  patch.resolve({ subtotal: 0, grand_total: 0 }); await fixture.settle();
  assert.equal(fixture.state.saveState, 'saved');
  fixture.state.setHeaderField('address', 'Another unsaved address'); await fixture.settle();
  assert.ok(['idle', 'local'].includes(fixture.state.saveState), 'Editing a saved document must immediately invalidate saved feedback');
});

test('tile PATCH only acknowledges its captured revision and a failed save can retry', async () => {
  const fixture = builder(); fixture.render(); fixture.navigate('A');
  fixture.requests[0].resolve(restoredDoc('A')); await fixture.settle();
  fixture.state.setHeaderField('address', 'First revision'); await fixture.settle();
  fixture.fireAutosave(); await fixture.settle();
  const first = fixture.requests[1];
  assert.equal(first.method, 'PATCH'); assert.equal(first.payload.address_snapshot, 'First revision');
  assert.equal(fixture.state.saveState, 'saving');
  fixture.state.setHeaderField('address', 'Newer revision'); await fixture.settle();
  assert.ok(['idle', 'local'].includes(fixture.state.saveState), 'Newer edits must remain unsaved on the server');
  first.resolve({ subtotal: 0, grand_total: 0 }); await fixture.settle();
  assert.ok(['idle', 'local'].includes(fixture.state.saveState), 'Newer edits must remain unsaved on the server');
  fixture.fireAutosave(); await fixture.settle();
  const second = fixture.requests[2];
  assert.equal(second.payload.address_snapshot, 'Newer revision');
  second.reject({ detail: 'Fixture save failure' }); await fixture.settle();
  assert.equal(fixture.state.saveState, 'error');
  const retry = fixture.state.retrySave(); await fixture.settle();
  assert.equal(fixture.state.saveState, 'saving');
  assert.equal(fixture.requests[3].payload.address_snapshot, 'Newer revision');
  fixture.requests[3].resolve({ subtotal: 0, grand_total: 0 }); await retry; await fixture.settle();
  assert.equal(fixture.state.saveState, 'saved');
});

test('a queued tile save cannot acknowledge edits made after it was enqueued', async () => {
  const fixture = builder(); fixture.render(); fixture.navigate('A');
  fixture.requests[0].resolve(restoredDoc('A')); await fixture.settle();
  fixture.state.setHeaderField('address', 'First revision'); await fixture.settle();
  fixture.fireAutosave(); await fixture.settle();
  const first = fixture.requests[1];
  fixture.state.setHeaderField('address', 'Queued revision'); await fixture.settle();
  fixture.fireAutosave(); await fixture.settle();
  assert.equal(fixture.requests.length, 2, 'The persistence queue must retain one in-flight write');
  fixture.state.setHeaderField('address', 'Latest revision'); await fixture.settle();
  first.resolve({ subtotal: 0, grand_total: 0 }); await fixture.settle();
  const queued = fixture.requests[2];
  assert.equal(queued.method, 'PATCH'); assert.equal(queued.payload.address_snapshot, 'Queued revision');
  queued.resolve({ subtotal: 0, grand_total: 0 }); await fixture.settle();
  assert.equal(fixture.state.header.address, 'Latest revision');
  assert.ok(['idle', 'local'].includes(fixture.state.saveState), 'Queued payload does not include the latest revision');
  fixture.fireAutosave(); await fixture.settle();
  const latest = fixture.requests[3];
  assert.equal(latest.payload.address_snapshot, 'Latest revision');
  latest.resolve({ subtotal: 0, grand_total: 0 }); await fixture.settle();
  assert.equal(fixture.state.saveState, 'saved');
});

test('empty quotation result settles its own view while optional selections remain pending', async () => {
  const fixture = screen(); fixture.render(); fixture.ready(true);
  fixture.state.setDocumentType("tiles_quotation"); await fixture.settle();
  fixture.requests[1].resolve([]); await fixture.settle();
  assert.equal(fixture.state.selectedLoading, false);
  assert.equal(fixture.state.loading, true);
});
const restoredDoc = id => ({ id, updated_at: '2026-10-27T00:00:00Z', number: id, doc_type: 'tiles_quotation', customer_id: `customer-${id}`, customer_name: `Customer ${id}`, phone_snapshot: '123', address_snapshot: `Address ${id}`, items: [] });

test('a late finish read cannot replace the chosen Glossy SKU or its persisted image', async () => {
  const fixture = builder(); fixture.render(); fixture.navigate('finish-quote');
  const original = restoredDoc('finish-quote');
  fixture.requests[0].resolve({
    ...original,
    items: [{ id: 'line', product_id: 'normal', sku: 'NORMAL', name: 'Test Tile',
      finish: 'Normal', image: 'normal-photo', size: '1200X1800', qty: 1, quantity_unit: 'Box' }],
  });
  await fixture.settle();
  const nova = fixture.state.selectRowFinish('line', 'nova');
  const glossy = fixture.state.selectRowFinish('line', 'glossy');
  await fixture.state.retrySave();
  assert.equal(fixture.requests.some(request => request.method === 'PATCH'), false);
  const variant = (id, finish) => ({
    id, sku: id.toUpperCase(), name: 'Test Tile', finish, size: '1200X1800',
    images: ['normal-photo'], product_image_urls: [id + '-swatch'],
    price: 135, available_sizes: ['1200X1800'],
    specs: { price_unit: 'sqft', sqft_per_box: 23.25, pcs_per_box: 1 },
  });
  fixture.requests.find(request => request.url === '/products/glossy').resolve(variant('glossy', 'Glossy'));
  await glossy; await fixture.settle();
  fixture.requests.find(request => request.url === '/products/nova').resolve(variant('nova', 'Nova'));
  assert.equal(await nova, false);
  fixture.requests.find(request => request.url.endsWith('/media')).resolve({
    updated_at: original.updated_at, items: [{ id: 'line', image: 'old-photo' }],
  });
  await fixture.settle();
  assert.equal(fixture.state.rows[0].image, 'glossy-swatch');
  fixture.fireAutosave(); await fixture.settle();
  const saved = fixture.requests.find(request => request.method === 'PATCH');
  const { id, product_id, sku, finish, image, size, qty, rate_sqft, box_sqft } = saved.payload.items[0];
  assert.deepEqual(
    { id, product_id, sku, finish, image, size, qty, rate_sqft, box_sqft },
    { id: 'line', product_id: 'glossy', sku: 'GLOSSY', finish: 'Glossy', image: 'glossy-swatch', size: '1200X1800', qty: 1, rate_sqft: 135, box_sqft: 23.25 },
  );
  saved.resolve({ updated_at: '2026-10-27T01:00:00Z', subtotal: 0, grand_total: 0 }); await fixture.settle();
  assert.equal(fixture.state.saveState, 'saved');
});

test('editing a legacy per-piece quantity does not save the old square-foot field as its offer', async () => {
  const fixture = builder(); fixture.render(); fixture.navigate('saved-per-piece');
  fixture.requests[0].resolve({
    ...restoredDoc('saved-per-piece'),
    items: [{ id: 'line', product_id: 'tile', sku: 'PIECE', name: 'Piece tile',
      quantity_unit: 'Pieces', price_basis: 'piece', pcs_per_box: '4', qty: 1,
      unit_price: 100, rate_box: 100, rate_sqft: 10, offer_rate: null }],
  });
  await fixture.settle();
  const [row] = fixture.state.rows;
  assert.equal(tilePriceExports.tileQuotationBoxRate(row), 400);
  fixture.state.updateRow(row.key, { totalBox: '2' });
  await fixture.settle();
  fixture.fireAutosave(); await fixture.settle();
  const [line] = fixture.requests.find(request => request.method === 'PATCH').payload.items;
  assert.equal(line.qty, 2);
  assert.equal(line.unit_price, 100);
  assert.equal(line.offer_rate, null);
});

test('a held customer correction cannot save document A into newly opened document B', async () => {
  const fixture = builder(); fixture.render(); fixture.navigate('A');
  fixture.requests[0].resolve(restoredDoc('A')); await fixture.settle();
  fixture.state.setHeaderField('customerName', 'Corrected A'); await fixture.settle();
  fixture.fireAutosave(); await fixture.settle();
  const customerPatch = fixture.requests[1]; assert.equal(customerPatch.url, '/customers/customer-A');
  fixture.navigate('B'); fixture.requests[2].resolve(restoredDoc('B')); await fixture.settle();
  customerPatch.resolve({}); await fixture.settle();
  assert.equal(fixture.requests.length, 3, 'Stale customer completion must not start a quotation write');
  assert.equal(fixture.state.header.customerName, 'Customer B');
  assert.equal(fixture.state.docId, 'B');
});

test('a held quotation create cannot republish its old route after navigation or unmount', async () => {
  for (const leave of ['navigate', 'unmount']) {
    const fixture = builder(); fixture.render();
    fixture.state.pickCustomer({ id: 'customer', name: 'Original customer' });
    fixture.state.setHeaderField('address', 'Address'); await fixture.settle();
    fixture.fireAutosave(); await fixture.settle();
    const create = fixture.requests[0]; assert.equal(create.url, '/quotations');
    if (leave === 'navigate') { fixture.navigate('B'); fixture.requests[1].resolve(restoredDoc('B')); await fixture.settle(); }
    else fixture.unmount();
    create.resolve({ id: 'old-create', number: 'TQ-old' }); await fixture.settle();
    assert.equal(fixture.parameterUpdates.length, 0);
    if (leave === 'navigate') assert.equal(fixture.state.docId, 'B');
  }
});


test('returning A after B restores local unsaved edits without reviving A’s older in-flight save', async () => {
  const fixture = builder(); fixture.render(); fixture.navigate('A');
  fixture.requests[0].resolve(restoredDoc('A')); await fixture.settle();
  fixture.state.setHeaderField('customerName', 'Obsolete A'); await fixture.settle();
  fixture.fireAutosave(); await fixture.settle();
  const customerPatch = fixture.requests[1];
  fixture.navigate('B'); fixture.requests[2].resolve(restoredDoc('B')); await fixture.settle();
  fixture.navigate('A'); fixture.requests[3].resolve(restoredDoc('A')); await fixture.settle();
  customerPatch.resolve({}); await fixture.settle();
  assert.equal(fixture.requests.length, 4);
  assert.equal(fixture.state.header.customerName, 'Obsolete A', 'Locally recovered edits survive navigation; the obsolete callback still starts no write');
});

for (const kind of ['architect', 'interior_designer']) {
  test(`tile partner selection autosaves actual ${kind} identity and restores its saved display fields`, async () => {
    const fixture = builder(); fixture.render(); fixture.navigate('partner-doc');
    fixture.requests[0].resolve(restoredDoc('partner-doc')); await fixture.settle();
    const partner = { id: `existing-${kind}`, type: kind, name: `Saved ${kind}`, company: 'Existing studio' };
    fixture.state.pickPartner(partner); await fixture.settle();
    fixture.fireAutosave(); await fixture.settle();
    const saved = fixture.requests.find(request => request.method === 'PATCH');
    assert.equal(saved.url, '/quotations/partner-doc');
    assert.equal(saved.payload.referrer_id, partner.id);
    assert.equal(saved.payload.referrer_type, kind);
    assert.equal(saved.options.floorId, 'ground-floor');
    assert.equal(fixture.requests.filter(request => request.method === 'POST').length, 0, 'Selecting an existing contact must not create a referrer or customer');
    saved.resolve({ subtotal: 0, grand_total: 0 }); await fixture.settle();
    const restored = builder(); restored.render(); restored.navigate('partner-doc');
    restored.requests[0].resolve({ ...restoredDoc('partner-doc'), referrer_id: partner.id, referrer_type: kind, referrer_name: partner.name, referrer_company: partner.company });
    await restored.settle();
    assert.equal(restored.state.partner.id, partner.id);
    assert.equal(restored.state.partner.type, kind);
    assert.equal(restored.state.partner.name, partner.name);
    assert.equal(restored.state.partner.company, partner.company);
    restored.state.pickPartner(null); await restored.settle();
    restored.fireAutosave(); await restored.settle();
    const cleared = restored.requests.find(request => request.method === 'PATCH');
    assert.equal(cleared.payload.referrer_id, '', 'Explicit removal must send an empty ID rather than omit the update');
    assert.equal(cleared.payload.referrer_type, null);
    cleared.resolve({ subtotal: 0, grand_total: 0 }); await restored.settle();
  });
}

test('first tile creation persists an explicitly chosen partner with a follow-up patch', async () => {
  const fixture = builder(); fixture.render();
  fixture.state.pickCustomer({ id: 'customer', name: 'Original customer', phone: '123' });
  fixture.state.setHeaderField('address', 'Tile partner create address');
  fixture.state.pickPartner({ id: 'explicit-interior', type: 'interior_designer', name: 'Chosen existing interior' });
  await fixture.settle(); fixture.fireAutosave(); await fixture.settle();
  const create = fixture.requests.find(request => request.method === 'POST');
  assert.equal(create.url, '/quotations');
  create.resolve({ id: 'created-partner-doc', number: 'TQ-PARTNER' }); await fixture.settle();
  const patch = fixture.requests.find(request => request.method === 'PATCH');
  assert.ok(patch, 'Quotation creation infers customer referral; an explicit document choice requires a follow-up PATCH');
  assert.equal(patch.url, '/quotations/created-partner-doc');
  assert.equal(patch.payload.referrer_id, 'explicit-interior');
  assert.equal(patch.payload.referrer_type, 'interior_designer');
  patch.resolve({ subtotal: 0, grand_total: 0 }); await fixture.settle();
  assert.equal(fixture.state.partner.id, 'explicit-interior');
  assert.equal(fixture.state.partner.type, 'interior_designer');
  const reloaded = builder(); reloaded.render(); reloaded.navigate('created-partner-doc');
  reloaded.requests[0].resolve({ ...restoredDoc('created-partner-doc'), referrer_id: patch.payload.referrer_id,
    referrer_type: patch.payload.referrer_type, referrer_name: 'Chosen existing interior', referrer_company: 'Saved interior studio' });
  await reloaded.settle();
  assert.equal(reloaded.state.partner.id, 'explicit-interior');
  assert.equal(reloaded.state.partner.type, 'interior_designer');
  assert.equal(reloaded.state.partner.company, 'Saved interior studio');
});

for (const fields of [
  { referrer_id: 'archived-reference', referrer_type: 'architect', referrer_name: 'Archived architect', referrer_company: 'Historical studio' },
  { referrer_id: null, referrer_type: null, referrer_name: 'Legacy free text architect', referrer_company: 'Legacy company' },
]) {
  test(`unrelated tile autosave preserves untouched ${fields.referrer_id ? 'archived' : 'legacy free text'} referral`, async () => {
    const fixture = builder(); fixture.render(); fixture.navigate('historical-partner');
    fixture.requests[0].resolve({ ...restoredDoc('historical-partner'), ...fields }); await fixture.settle();
    fixture.state.setHeaderField('address', 'Corrected address only'); await fixture.settle();
    fixture.fireAutosave(); await fixture.settle();
    const patch = fixture.requests.find(request => request.method === 'PATCH');
    assert.equal(patch.url, '/quotations/historical-partner');
    assert.equal(Object.hasOwn(patch.payload, 'referrer_id'), false, 'Unchanged referral must be omitted so archived identities are not revalidated or legacy text cleared');
    assert.equal(Object.hasOwn(patch.payload, 'referrer_type'), false);
    patch.resolve({ subtotal: 0, grand_total: 0 }); await fixture.settle();
    assert.equal(fixture.state.partner?.name || fixture.state.legacyPartnerLabel, fields.referrer_name, 'Unrelated edits retain the historical display label without inventing an identity');
  });
}


test('failed first-create partner patch retries the retained document without another creation', async () => {
  const fixture = builder(); fixture.render();
  fixture.state.pickCustomer({ id: 'customer', name: 'Original customer', phone: '123' });
  fixture.state.setHeaderField('address', 'Partner retry address');
  fixture.state.pickPartner({ id: 'retry-architect', type: 'architect', name: 'Retry architect' });
  await fixture.settle(); fixture.fireAutosave(); await fixture.settle();
  const create = fixture.requests.find(request => request.method === 'POST');
  create.resolve({ id: 'retained-partner-doc', number: 'TQ-RETRY' }); await fixture.settle();
  const failed = fixture.requests.find(request => request.method === 'PATCH');
  assert.ok(failed);
  failed.reject({ detail: 'Synthetic interrupted partner patch' }); await fixture.settle();
  assert.equal(fixture.state.docId, 'retained-partner-doc');
  assert.equal(fixture.state.saveState, 'error');
  assert.equal(fixture.state.partner.id, 'retry-architect');
  const retry = fixture.state.retrySave(); await fixture.settle();
  const patches = fixture.requests.filter(request => request.method === 'PATCH');
  assert.equal(patches.length, 2);
  assert.equal(patches[1].url, '/quotations/retained-partner-doc');
  assert.equal(patches[1].payload.referrer_id, 'retry-architect');
  assert.equal(patches[1].payload.referrer_type, 'architect');
  assert.equal(fixture.requests.filter(request => request.method === 'POST').length, 1, 'A persisted document ID must survive the secondary write failure');
  patches[1].resolve({ subtotal: 0, grand_total: 0 }); await retry; await fixture.settle();
  assert.equal(fixture.state.saveState, 'saved');
  assert.equal(fixture.parameterUpdates.at(-1).id, 'retained-partner-doc');
});

test('a newer partner selection during first creation remains dirty and replaces the earlier saved choice', async () => {
  const fixture = builder(); fixture.render();
  fixture.state.pickCustomer({ id: 'customer', name: 'Original customer', phone: '123' });
  fixture.state.setHeaderField('address', 'Partner race address');
  fixture.state.pickPartner({ id: 'old-architect', type: 'architect', name: 'Earlier architect' });
  await fixture.settle(); fixture.fireAutosave(); await fixture.settle();
  const create = fixture.requests.find(request => request.method === 'POST');
  fixture.state.pickPartner({ id: 'new-interior', type: 'interior_designer', name: 'Newer interior' });
  await fixture.settle();
  create.resolve({ id: 'partner-race-doc', number: 'TQ-RACE' }); await fixture.settle();
  const firstPatch = fixture.requests.find(request => request.method === 'PATCH');
  assert.equal(firstPatch.payload.referrer_id, 'old-architect');
  firstPatch.resolve({ subtotal: 0, grand_total: 0 }); await fixture.settle();
  assert.equal(fixture.state.partner.id, 'new-interior', 'Completion must not replace edits typed during the request');
  fixture.fireAutosave(); await fixture.settle();
  const patches = fixture.requests.filter(request => request.method === 'PATCH');
  assert.equal(patches.length, 2, 'The newer partner must schedule another autosave');
  assert.equal(patches[1].url, '/quotations/partner-race-doc');
  assert.equal(patches[1].payload.referrer_id, 'new-interior');
  assert.equal(patches[1].payload.referrer_type, 'interior_designer');
  assert.equal(fixture.requests.filter(request => request.method === 'POST').length, 1);
  patches[1].resolve({ subtotal: 0, grand_total: 0 }); await fixture.settle();
});


test('clearing a legacy name-only reference schedules autosave without any other edit', async () => {
  const fixture = builder(); fixture.render(); fixture.navigate('legacy-clear');
  fixture.requests[0].resolve({ ...restoredDoc('legacy-clear'), referrer_name: 'Legacy architect' }); await fixture.settle();
  fixture.state.pickPartner(null); await fixture.settle(); fixture.fireAutosave(); await fixture.settle();
  const patch = fixture.requests.find(request => request.method === 'PATCH');
  assert.ok(patch); assert.equal(patch.payload.referrer_id, ''); assert.equal(patch.payload.referrer_type, null);
  patch.resolve({}); await fixture.settle();
  assert.equal(fixture.state.legacyPartnerLabel, '');
});

for (const docType of ['tiles_selection', 'tiles_quotation']) {
  test(`Ground Floor deletes only the confirmed ${docType} and coalesces repeated clicks`, async () => {
    const f = screen(); f.render(); f.ready(true);
    const target = { id: 'remove', doc_type: docType };
    f.requests[0].resolve(docType === 'tiles_selection' ? [target, { id: 'other-selection' }] : [{ id: 'other-selection' }]);
    f.requests[1].resolve(docType === 'tiles_quotation' ? [target, { id: 'other-quotation' }] : [{ id: 'other-quotation' }]);
    await f.settle();
    f.state.setDeleteTarget(target); await f.settle();
    const deletion = f.state.deleteDocument();
    void f.state.deleteDocument();
    assert.equal(f.requests.filter(r => r.method === 'DELETE').length, 1);
    const request = f.requests.at(-1);
    assert.equal(request.url, '/quotations/remove');
    assert.equal(request.options.floorId, 'ground-floor');
    request.resolve({ ok: true }); await deletion; await f.settle();
    assert.deepEqual(Array.from(f.state.documents[docType], d => d.id), [docType === 'tiles_selection' ? 'other-selection' : 'other-quotation']);
  });
}

test('failed tile deletion retains its document and explains the server protection', async () => {
  const f = screen(); f.render(); f.ready(true);
  const target = { id: 'ordered', doc_type: 'tiles_quotation' };
  f.requests[0].resolve([]); f.requests[1].resolve([target]); await f.settle();
  f.state.setDeleteTarget(target); await f.settle();
  const deletion = f.state.deleteDocument();
  f.requests.at(-1).reject({ detail: 'This quotation has an order' }); await deletion; await f.settle();
  assert.equal(f.state.documents.tiles_quotation[0].id, 'ordered');
  assert.equal(f.state.deleteError, 'This quotation has an order');
  assert.equal(f.state.deleting, false);
});

test('tile deletion cannot begin without delete access or publish across a changed floor', async () => {
  const denied = screen({ canDelete: false }); denied.render(); denied.ready(true);
  denied.state.setDeleteTarget({ id: 'remove', doc_type: 'tiles_selection' }); await denied.settle();
  await denied.state.deleteDocument();
  assert.equal(denied.requests.filter(r => r.method === 'DELETE').length, 0);
  const f = screen(); f.render(); f.ready(true);
  f.requests[0].resolve([]); f.requests[1].resolve([]); await f.settle();
  f.state.setDeleteTarget({ id: 'remove', doc_type: 'tiles_selection' }); await f.settle();
  const deletion = f.state.deleteDocument(); f.ready(false);
  f.requests.at(-1).resolve({ ok: true }); await deletion; await f.settle();
  assert.equal(f.state, null);
});


test('partial tile details and photos survive immediate unmount/reload before network autosave', async () => {
  const drafts = new Map();
  const original = builder({ drafts }); original.render(); await original.settle();
  original.state.setHeaderField('address', 'Partial site address');
  original.state.applyProduct(original.state.rows[0].key, { id: 'tile-photo', name: 'Photo tile', sku: 'TILE', images: ['https://media.example/tile.jpg'], available_sizes: ['600x600'], price: 20, specs: {} });
  await original.settle();
  original.state.updateRow(original.state.rows[0].key, { totalBox: '' }); await original.settle();
  assert.equal(original.requests.filter(request => ['POST', 'PATCH'].includes(request.method)).length, 0, 'Incomplete draft must not submit invalid quantities');
  assert.equal(drafts.size, 1);
  original.unmount();
  const restored = builder({ drafts }); restored.render(); await restored.settle();
  assert.equal(restored.state.header.address, 'Partial site address');
  assert.equal(restored.state.rows[0].productId, 'tile-photo');
  assert.equal(restored.state.rows[0].image, 'https://media.example/tile.jpg');
  assert.equal(restored.state.rows[0].totalBox, '', 'Incomplete quantities are kept exactly');
  assert.equal(restored.requests.filter(request => ['POST', 'PATCH'].includes(request.method)).length, 0);
});

test('a named tile quotation creates a server draft without requiring its address', async () => {
  const fixture = builder(); fixture.render(); await fixture.settle();
  fixture.state.pickCustomer({ id: 'customer', name: 'Named draft', phone: '' }); await fixture.settle();
  fixture.fireAutosave(); await fixture.settle();
  const create = fixture.requests.find(request => request.method === 'POST');
  assert.equal(create.url, '/quotations');
  assert.equal(create.payload.address_snapshot, null);
  assert.match(create.payload.client_draft_id, /^[0-9a-f-]{36}$/);
});

test('a lost first-create response retains the same create identity and applies newer fields on replay', async () => {
  const drafts = new Map();
  const original = builder({ drafts }); original.render(); await original.settle();
  original.state.pickCustomer({ id: 'customer', name: 'Recover create', phone: '' }); await original.settle();
  original.fireAutosave(); await original.settle();
  const create = original.requests[0];
  create.reject({ detail: 'Response interrupted' }); await original.settle(); original.unmount();
  const restored = builder({ drafts }); restored.render(); await restored.settle();
  assert.equal(restored.state.header.customerName, 'Recover create');
  restored.state.setHeaderField('address', 'Newer address after interruption'); await restored.settle();
  restored.fireAutosave(); await restored.settle();
  const replay = restored.requests[0];
  assert.equal(replay.payload.client_draft_id, create.payload.client_draft_id);
  replay.resolve({ id: 'one-document', number: 'TQ-1', updated_at: 'old', create_original_updated_at: 'old', create_replayed: true, status: 'draft', doc_type: 'tiles_quotation' }); await restored.settle();
  const patch = restored.requests.find(request => request.method === 'PATCH');
  assert.equal(patch.url, '/quotations/one-document');
  assert.equal(patch.payload.address_snapshot, 'Newer address after interruption');
  assert.equal(patch.payload.expected_updated_at, 'old');
  patch.resolve({ updated_at: 'new', subtotal: 0, grand_total: 0 }); await restored.settle();
  assert.equal(restored.state.saveState, 'saved');
  assert.equal(drafts.size, 0, 'Only acknowledged edits are removed from recovery');
});

test('discarding a local-only tile draft reserves cancellation so a late first-create cannot survive', async () => {
  const fixture = builder(); fixture.render(); await fixture.settle();
  fixture.state.setHeaderField('address', 'Unsaved draft'); await fixture.settle();
  assert.equal(fixture.drafts.size, 1); assert.equal(fixture.state.hasDraft, true);
  const deleting = fixture.state.deleteDocument(); await fixture.settle();
  const cancel = fixture.requests.find(request => request.method === 'DELETE');
  assert.match(cancel.url, /^\/quotations\/client-draft\/[0-9a-f-]+\?doc_type=tiles_quotation$/);
  cancel.resolve({ ok: true });
  assert.equal(await deleting, true); await fixture.settle(); assert.equal(fixture.drafts.size, 0);
});

test('saved tile recovery never overwrites a newer server revision automatically', async () => {
  const drafts = new Map();
  const original = builder({ drafts, initialParams: { id: 'saved' } }); original.render();
  original.requests[0].resolve(restoredDoc('saved')); await original.settle();
  original.state.setHeaderField('address', 'Local unsynced address'); await original.settle(); original.unmount();
  const restored = builder({ drafts, initialParams: { id: 'saved' } }); restored.render();
  restored.requests[0].resolve({ ...restoredDoc('saved'), updated_at: '2026-10-27T05:00:00Z', address_snapshot: 'New server address' }); await restored.settle();
  assert.equal(restored.state.header.address, 'New server address');
  assert.equal(restored.state.recoveryDraft.header.address, 'Local unsynced address');
  restored.fireAutosave(); await restored.settle();
  assert.equal(restored.requests.length, 1, 'Conflicting recovery requires the explicit restore action');
});

test('saved tile document to New on the same mounted builder resets every persistence identity', async () => {
  const fixture = builder({ initialParams: { id: 'old-doc' } }); fixture.render();
  fixture.requests[0].resolve(restoredDoc('old-doc')); await fixture.settle();
  fixture.state.setHeaderField('address', 'Pending old draft'); await fixture.settle();
  fixture.navigate(undefined); await fixture.settle();
  assert.equal(fixture.state.docId, null); assert.equal(fixture.state.customerId, null);
  assert.equal(fixture.state.header.customerName, ''); assert.equal(fixture.state.header.address, '');
  assert.equal(fixture.state.rows.some(row => row.productId), false);
  fixture.state.pickCustomer({ id: 'new-customer', name: 'New customer', phone: '' }); await fixture.settle();
  fixture.fireAutosave(); await fixture.settle();
  const create = fixture.requests.find(request => request.method === 'POST');
  assert.equal(create.url, '/quotations'); assert.equal(create.payload.customer_id, 'new-customer');
  assert.equal(fixture.requests.some(request => request.method === 'PATCH' && request.url === '/quotations/old-doc'), false);
});


for (const changed of [
  { status: 'draft', doc_type: 'tiles_quotation', updated_at: 'external-edit' },
  { status: 'ordered', doc_type: 'tiles_quotation', updated_at: 'first-create' },
  { status: 'draft', doc_type: 'tiles_selection', updated_at: 'first-create' },
]) test(`lost-create replay protects external ${changed.status}/${changed.doc_type}/${changed.updated_at}`, async () => {
  const fixture = builder(); fixture.render(); await fixture.settle();
  fixture.state.pickCustomer({ id: 'customer', name: 'Interrupted customer', phone: '' }); await fixture.settle();
  fixture.fireAutosave(); await fixture.settle();
  fixture.requests[0].resolve({ id: 'saved-remotely', number: 'TQ-1', create_replayed: true, create_original_updated_at: 'first-create', ...changed }); await fixture.settle();
  assert.equal(fixture.requests.filter(request => request.method === 'PATCH').length, 0);
  assert.equal(fixture.state.docId, null, 'Unreviewed replay must not become the current deletion/edit target');
  assert.equal(fixture.state.recoveryDraft.documentId, 'saved-remotely');
  fixture.fireAutosave(); await fixture.settle();
  assert.equal(fixture.requests.length, 1, 'Recovery blocks further writes until reviewed');
});

test('failed cancellation retains a local draft instead of falsely reporting deletion', async () => {
  const fixture = builder(); fixture.render(); await fixture.settle();
  fixture.state.setHeaderField('address', 'Keep until cancellation succeeds'); await fixture.settle();
  const deleting = fixture.state.deleteDocument(); await fixture.settle();
  fixture.requests[0].reject({ detail: 'Cancellation unavailable' });
  assert.equal(await deleting, false); await fixture.settle();
  assert.equal(fixture.drafts.size, 1);
  assert.equal(fixture.state.header.address, 'Keep until cancellation succeeds');
});

test('a deletion waiting on document A save cannot delete newly opened document B', async () => {
  const fixture = builder({ initialParams: { id: 'A' } }); fixture.render();
  fixture.requests[0].resolve(restoredDoc('A')); await fixture.settle();
  fixture.state.setHeaderField('address', 'Correct A address'); await fixture.settle();
  fixture.fireAutosave(); await fixture.settle();
  const patchA = fixture.requests[1];
  const deleting = fixture.state.deleteDocument(); await fixture.settle();
  fixture.navigate('B'); fixture.requests[2].resolve(restoredDoc('B')); await fixture.settle();
  patchA.resolve({ updated_at: 'updated-A' }); await fixture.settle();
  const remove = fixture.requests.find(request => request.method === 'DELETE');
  assert.equal(remove.url, '/quotations/A');
  remove.resolve({ ok: true }); await deleting; await fixture.settle();
  assert.equal(fixture.state.docId, 'B'); assert.equal(fixture.state.header.customerName, 'Customer B');
});

test('lost customer-create response preserves corrected customer fields before creating the quotation', async () => {
  const fixture = builder(); fixture.render(); await fixture.settle();
  fixture.state.setHeaderField('customerName', 'Original name'); await fixture.settle();
  fixture.fireAutosave(); await fixture.settle();
  const lookup = fixture.requests[0];
  assert.match(lookup.url, /^\/customer-search\/candidates\?/);
  lookup.resolve([]); await fixture.settle();
  const original = fixture.requests[1];
  assert.equal(original.url, '/customers');
  original.reject({ detail: 'Response interrupted' }); await fixture.settle();
  fixture.unmount();

  const restored = builder({ drafts: fixture.drafts }); restored.render(); await restored.settle();
  restored.state.setHeaderField('customerName', 'Corrected name');
  restored.state.setHeaderField('phone', '9000000001'); await restored.settle();
  restored.fireAutosave(); await restored.settle();
  const replay = restored.requests[0];
  assert.equal(replay.url, '/customers', 'Retry the persisted intent without finding the very record it just created');
  assert.equal(replay.payload.client_draft_id, original.payload.client_draft_id);
  assert.equal(replay.payload.name, original.payload.name);
  replay.resolve({ id: 'created-customer', name: 'Original name', phone: '' }); await restored.settle();
  const correction = restored.requests[1];
  assert.equal(correction.method, 'PATCH');
  assert.equal(correction.url, '/customers/created-customer');
  assert.equal(correction.payload.name, 'Corrected name');
  assert.equal(correction.payload.phone, '9000000001');
  correction.resolve({}); await restored.settle();
  assert.equal(restored.requests[2].url, '/quotations');
  assert.equal(restored.requests[2].payload.customer_id, 'created-customer');
});

for (const docType of ['tiles_selection', 'tiles_quotation']) test(`${docType}: explicit customer choice fills saved walk-in contact/address and replaces stale identity`, async () => {
  const fixture = builder({docType}); fixture.render(); await fixture.settle();
  fixture.state.setHeaderField('address', 'Other customer address');
  fixture.state.setHeaderField('phone', '111'); await fixture.settle();
  fixture.state.pickCustomer({id:'walkin-person', name:'Walkin Customer', phone:'9876543210', address:'12 Saved Walkin Road'}); await fixture.settle();
  assert.equal(fixture.state.header.address, '12 Saved Walkin Road');
  assert.equal(fixture.state.header.phone, '9876543210');
  assert.equal(fixture.state.customerId, 'walkin-person');
  fixture.state.pickCustomer({id:'empty-person', name:'No Contact'}); await fixture.settle();
  assert.equal(fixture.state.header.address, ''); assert.equal(fixture.state.header.phone, '');
  assert.equal(fixture.state.customerId, 'empty-person');
});

test('typing a name for customer lookup holds remote creation until explicit choice or field exit', async () => {
  const fixture = builder(); fixture.render(); await fixture.settle();
  const owner = {}; fixture.state.setCustomerLookupActive(true, owner); fixture.state.setHeaderField('customerName', 'Existing visitor'); await fixture.settle();
  fixture.fireAutosave(); await fixture.settle();
  assert.equal(fixture.requests.filter(r => r.method === 'POST').length, 0);
  fixture.state.pickCustomer({id:'visitor', name:'Existing visitor', phone:'123', address:'Saved address'});
  fixture.state.setCustomerLookupActive(false, owner); await fixture.settle(); fixture.fireAutosave(); await fixture.settle();
  assert.equal(fixture.requests.find(r => r.method === 'POST').payload.customer_id, 'visitor');
});

test('an obsolete name field cannot release a replacement field’s autosave gate', async () => {
  const fixture = builder(); fixture.render(); await fixture.settle();
  const oldOwner = {}, newOwner = {};
  fixture.state.setHeaderField('customerName', 'Existing visitor');
  fixture.state.setCustomerLookupActive(true, oldOwner);
  fixture.state.setCustomerLookupActive(true, newOwner);
  fixture.state.setCustomerLookupActive(false, oldOwner); await fixture.settle();
  fixture.fireAutosave(); await fixture.settle();
  assert.equal(fixture.requests.filter(r => r.method === 'POST').length, 0);
  fixture.state.setCustomerLookupActive(false, newOwner); await fixture.settle();
  fixture.fireAutosave(); await fixture.settle();
  const lookup = fixture.requests[0];
  assert.match(lookup.url, /^\/customer-search\/candidates\?/);
  lookup.resolve([]); await fixture.settle();
  assert.equal(fixture.requests.filter(r => r.method === 'POST').length, 1);
});

test('name field unmount releases autosave and refocus cancels the obsolete delayed blur', () => {
  const hooks=[], effects=[], timers=new Map(), changes=[]; let cursor=0, next=0;
  const equal=(a,b)=>a&&b&&a.length===b.length&&a.every((v,i)=>Object.is(v,b[i]));
  const react={
    useState(initial){const i=cursor++; hooks[i]||={value:initial}; return [hooks[i].value,v=>{hooks[i].value=typeof v==='function'?v(hooks[i].value):v;}];},
    useRef(initial){return hooks[cursor++]||={current:initial};},
    useCallback(fn,deps){const i=cursor++;if(!equal(hooks[i]?.deps,deps))hooks[i]={value:fn,deps};return hooks[i].value;},
    useEffect(fn,deps){const i=cursor++;if(!equal(hooks[i]?.deps,deps)){const cleanup=hooks[i]?.cleanup;hooks[i]={deps};effects.push(()=>{cleanup?.();hooks[i].cleanup=fn();});}},
  };
  const start=builderSource.indexOf('function CustomerNameField(');
  const end=builderSource.indexOf('\nconst suggestStyles',start);
  const compiled=ts.transpileModule('export '+builderSource.slice(start,end),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText;
  const exports={};
  vm.runInNewContext(compiled,{...react,exports,require:()=>({jsx:(type,props)=>({type,props}),jsxs:(type,props)=>({type,props})}),
    AbortController,useAuth:()=>({staff:{id:'owner'}}),api:{get:()=>new Promise(()=>{})},TILES_FLOOR_ID:'ground-floor',
    View:'View',TextInput:'TextInput',ScrollView:'ScrollView',Text:'Text',Button:'Button',ExistingTileCustomer:'ExistingTileCustomer',cellStyles:{input:{}},customerNameStyles:{},suggestStyles:{},colors:{},type:{},
    setTimeout:(fn,delay)=>{const id=++next;timers.set(id,{fn,delay});return id;},clearTimeout:id=>timers.delete(id),
  });
  const props={value:'Existing visitor',customerId:null,onChangeText(){},onPickCustomer(){},onLookupActive:(active,owner)=>changes.push({active,owner})};
  const findInput = node => {
    if (node?.type === 'TextInput') return node;
    return [node?.props?.children].flat().filter(Boolean).map(findInput).find(Boolean);
  };
  const render = () => {
    cursor = 0;
    const tree = exports.CustomerNameField(props);
    while (effects.length) effects.shift()();
    const input = findInput(tree);
    assert.ok(input);
    return input.props;
  };
  let input=render();input.onFocus();input=render();input.onBlur();
  assert([...timers.values()].some(t=>t.delay===180));
  input.onFocus();assert(![...timers.values()].some(t=>t.delay===180));
  assert.equal(changes.at(-1).active,true);
  input=render();input.onBlur();
  for(const hook of hooks)hook.cleanup?.();
  assert.equal(changes.at(-1).active,false);
  assert.equal(changes.at(-1).owner,changes[0].owner);
  assert(![...timers.values()].some(t=>t.delay===180));
});
