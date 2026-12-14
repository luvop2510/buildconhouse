import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { formatDepartmentPhone, formatPhone } from '../src/utils/phone.ts';

for (const file of ['../app/_layout.tsx', '../app/_layout.web.tsx']) assert.match(readFileSync(new URL(file, import.meta.url), 'utf8'), /useKeyboardViewport\(\)/);
const source = readFileSync(new URL('../src/hooks/use-keyboard-viewport.ts', import.meta.url), 'utf8');
const viewport = new EventTarget(); Object.assign(viewport, { height: 1024, width: 390, offsetTop: 0, scale: 1 });
const win = new EventTarget(); win.visualViewport = viewport;
win.matchMedia = () => ({ matches: true });
let styleReads = 0, scrollWrites = 0;
let smallHeight = 980;
win.getComputedStyle = (element, pseudo) => {
  if (pseudo) return { height: `${smallHeight}px` };
  styleReads++;
  return { overflowY: element.overflowY || 'visible' };
};
const doc = new EventTarget(), properties = new Map();
let writes = 0, cleanup;
const attributes = new Map();
doc.documentElement = {
  setAttribute: (name, value) => attributes.set(name, value),
  removeAttribute: name => attributes.delete(name),
  style: { setProperty: (key, value) => { writes++; properties.set(key, value); }, removeProperty: key => properties.delete(key) } };
doc.body = { overflowY: 'hidden', parentElement: null, clientTop: 0, clientHeight: 1024, scrollHeight: 1800, scrollTop: 0, getBoundingClientRect: () => ({ top: 0 }) };
const panel = { overflowY: 'auto', parentElement: doc.body, clientTop: 0, clientHeight: 1000, scrollHeight: 1800, scrollTop: 0, getBoundingClientRect: () => ({ top: 0 }) };
let panelScrollTop = 0;
Object.defineProperty(panel, 'scrollTop', { get: () => panelScrollTop, set: value => { scrollWrites++; panelScrollTop = value; } });
class Input {
  parentElement = panel;
  box = { top: 40, bottom: 90 };
  matches(selector) { return !selector.startsWith('select,'); }
  option = null;
  closest() { return this.option ? { querySelector: () => this.option } : null; }
  getBoundingClientRect() { const top = this.box.top - panel.scrollTop, bottom = this.box.bottom - panel.scrollTop; return { top, bottom, height: bottom - top }; }
  scrollIntoView() { assert.fail('Never pan the document or hidden application root'); }
}
doc.activeElement = new Input();
const callbacks = new Map(); let nextFrame = 0;
const frames = () => { for (const [id, callback] of [...callbacks]) { callbacks.delete(id); callback(); } };
const flush = () => { frames(); frames(); };
const exports = {};
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, {
  exports, window: win, document: doc, HTMLElement: Input, Event,
  requestAnimationFrame: callback => { const id = ++nextFrame; callbacks.set(id, callback); return id; }, cancelAnimationFrame: id => callbacks.delete(id),
  require: name => name === 'react' ? { useEffect: effect => { cleanup = effect(); } } : { Platform: { OS: 'web' } },
});
exports.useKeyboardViewport(); flush();
assert.equal(properties.get('--forge-visible-height'), '1024px'); assert.equal(panel.scrollTop, 0);
viewport.height = 976;
viewport.dispatchEvent(new Event('resize')); flush();
assert.equal(attributes.has('data-keyboard-open'), false, 'Toolbar travel and fractional differences do not hide actions');

Object.assign(viewport, { height: 300, offsetTop: 20 }); doc.activeElement.box = { top: 700, bottom: 750 };
const beforeBurst = writes;
for (let i = 0; i < 30; i++) { viewport.dispatchEvent(new Event('resize')); viewport.dispatchEvent(new Event('scroll')); }
assert.equal(callbacks.size, 1); flush();
assert.equal(writes - beforeBurst, 2); assert.equal(properties.get('--forge-visible-top'), '20px');
assert.equal(attributes.get('data-keyboard-open'), 'true');
assert.equal(panel.scrollTop, 438, 'Reveal only the clipped distance, retaining eight-pixel margin');
assert.equal(doc.body.scrollTop, 0, 'Body remains anchored');
const stable = panel.scrollTop, afterResize = writes;
const beforeTypingStyles = styleReads, beforeTypingScrolls = scrollWrites;
for (let i = 0; i < 3; i++) { viewport.dispatchEvent(new Event('scroll')); doc.dispatchEvent(new Event('input')); flush(); }
assert.equal(panel.scrollTop, stable, 'Visible typing does not bounce the field'); assert.equal(writes, afterResize);
assert.equal(styleReads, beforeTypingStyles, 'Typing does not read ancestor geometry');
assert.equal(scrollWrites, beforeTypingScrolls, 'Visible keystrokes must not issue no-op scroll writes');
viewport.offsetTop = 25; viewport.dispatchEvent(new Event('scroll')); flush();
assert.equal(panel.scrollTop, stable, 'User panning never triggers automatic reveal');
panel.clientHeight = 200; panel.getBoundingClientRect = () => ({ top: 25 }); panel.scrollTop = 0;
doc.activeElement.box = { top: 160, bottom: 240 }; doc.dispatchEvent(new Event('focusin')); flush();
assert.equal(panel.scrollTop, 23, 'Nested scrollport clipping participates in reveal');
panel.scrollTop = 0; doc.activeElement.box = { top: 160, bottom: 760 }; doc.dispatchEvent(new Event('focusin')); flush();
const tallPosition = panel.scrollTop;
for (let i = 0; i < 5; i++) { doc.dispatchEvent(new Event('input')); flush(); }
assert.equal(panel.scrollTop, tallPosition, 'A tall field anchors its top instead of alternating between edges');
// A nested form can be entirely below its outer scrollport after the keyboard
// opens. The outer form must move before the inner clipping area can intersect it.
const outer = { overflowY: 'auto', parentElement: doc.body, clientTop: 0, clientHeight: 300,
  scrollHeight: 1000, scrollTop: 0, getBoundingClientRect: () => ({ top: 0 }) };
panel.parentElement = outer; panel.clientHeight = 200; panel.scrollTop = 0;
panel.getBoundingClientRect = () => ({ top: 600 - outer.scrollTop });
doc.activeElement.getBoundingClientRect = () => {
  const top = 620 - outer.scrollTop - panel.scrollTop;
  return { top, bottom: top + 50, height: 50 };
};
Object.assign(viewport, { height: 300, offsetTop: 0 });
viewport.dispatchEvent(new Event('resize')); doc.dispatchEvent(new Event('focusin')); flush();
assert.equal(outer.scrollTop, 378, 'Reveal an entirely clipped nested form using the outer scrollport');
assert.equal(panel.scrollTop, 0, 'An already visible inner field needs no inner scrolling');
assert.equal(doc.activeElement.getBoundingClientRect().bottom, 292, 'Focused field fits with the eight-pixel margin');
const nestedPosition = outer.scrollTop;
for (let i = 0; i < 3; i++) { doc.dispatchEvent(new Event('input')); flush(); }
assert.equal(outer.scrollTop, nestedPosition, 'Nested form stays stable through subsequent typing');
outer.scrollTop = 0; outer.scrollHeight = 2000; panel.scrollTop = 0;
doc.activeElement.getBoundingClientRect = () => {
  const top = 1200 - outer.scrollTop - panel.scrollTop;
  return { top, bottom: top + 50, height: 50 };
};
doc.dispatchEvent(new Event('focusin')); flush();
assert.equal(panel.scrollTop, 458, 'Reveal inside an offscreen scrollport before moving its outer form');
assert.equal(outer.scrollTop, 500, 'Outer movement reveals the nested field after its own clipping is resolved');
assert.equal(doc.activeElement.getBoundingClientRect().bottom, 292);
panel.parentElement = doc.body;
Object.assign(viewport, { height: 150, scale: 2 }); viewport.dispatchEvent(new Event('resize')); doc.dispatchEvent(new Event('input')); flush();
assert.equal(panel.scrollTop, 458); assert.equal(properties.get('--forge-visible-height'), '300px', 'Pinch zoom retains ordinary browser pan/zoom');
viewport.scale = 1;
viewport.height = 980;
viewport.offsetTop = 0;
viewport.dispatchEvent(new Event('resize')); flush();
assert.equal(attributes.has('data-keyboard-open'), false, 'Restores actions when the viewport recovers while input remains focused');
assert.equal(panel.scrollTop, 458, 'Keyboard dismissal keeps the local scroll position');
viewport.height = 300;
smallHeight = 300; // Chromium resizes both the layout and visual viewport.
viewport.dispatchEvent(new Event('resize')); flush();
assert.equal(attributes.has('data-keyboard-open'), true);
panel.getBoundingClientRect = () => ({ top: 0 }); panel.scrollTop = 0; panel.clientHeight = 300;
doc.activeElement.getBoundingClientRect = () => ({ top: 210 - panel.scrollTop, bottom: 250 - panel.scrollTop, height: 40 });
doc.activeElement.option = { getBoundingClientRect: () => ({ bottom: 315 - panel.scrollTop }) };
doc.dispatchEvent(new Event('forge:reveal-focused-input')); flush();
assert.equal(panel.scrollTop, 23, 'Async options reveal alongside the input in its own form');
cleanup(); flush();
assert.equal(attributes.size, 0);
assert.equal(properties.size, 0); const finalWrites = writes;
viewport.dispatchEvent(new Event('resize')); doc.dispatchEvent(new Event('focusin')); doc.dispatchEvent(new Event('input')); win.dispatchEvent(new Event('resize')); flush();
assert.equal(writes, finalWrites);
console.log('Keyboard viewport: minimal container-only reveal, stable typing/tall fields, clipping, frame coalescing, pinch zoom and cleanup passed.');

// Render the actual shared input and shell with native platform primitives.
function renderModule(path, platform) {
  const result = { exports: {} };
  const jsx = (type, props) => ({ type, props });
  vm.runInNewContext(ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText, {
    module: result, exports: result.exports,
    require: name => name === 'react' ? { createContext: value => ({ value }), useContext: context => context.value, forwardRef: render => render, useRef: value => ({ current: value }), useState: value => [value, () => {}], useEffect() {} }
      : name === 'react/jsx-runtime' ? { jsx, jsxs: jsx }
      : name === 'react-native' ? { Platform: { OS: platform }, StyleSheet: { flatten: value => value }, Text: 'Text', TextInput: 'TextInput', View: 'View' }
      : name === 'react-native-safe-area-context' ? { SafeAreaView: 'SafeAreaView' }
      : name.endsWith('appTextFamily') ? { appTextFamily: () => 'System' }
      : name.endsWith('/phone') ? { formatDepartmentPhone, formatPhone }
      : name.endsWith('use-input-active') ? { reportInputFocus() {} }
      : name.endsWith('WorkspaceControls') ? { useWorkspaceControlsCollapsed: () => false }
      : { color: {}, layout: {} },
  });
  return result.exports;
}
for (const platform of ['android', 'ios', 'web']) {
  const input = renderModule('../src/components/AppText.tsx', platform).TextInput;
  assert.equal(input({ value: 'Visible draft' }, null).props.disableFullscreenUI, platform === 'android', 'Android entry stays in the actual field instead of the IME fullscreen editor');
  assert.equal(input({ disableFullscreenUI: false }, null).props.disableFullscreenUI, false, 'Preserve an explicit native caller override');
  const { AppScaffold } = renderModule('../src/components/mobile/AppScaffold.tsx', platform);
  const navigation = { key: 'same-mounted-navigation' };
  const hidden = AppScaffold({ bottomNavigation: navigation, bottomNavigationHidden: true }).props.children[1];
  assert.equal(hidden.props.children, navigation);
  assert.equal(hidden.props.style[1].position, 'absolute', 'Hidden navigation releases its height on native Android as well as web');
  assert.equal(hidden.props.pointerEvents, 'none');
  assert.equal(hidden.props['aria-hidden'], true);
  const visible = AppScaffold({ bottomNavigation: navigation }).props.children[1];
  assert.equal(visible.props.style[1], null);
}
const config = JSON.parse(readFileSync(new URL('../app.json', import.meta.url), 'utf8'));
assert.equal(config.expo.android.softwareKeyboardLayoutMode, 'resize');
assert.doesNotMatch(readFileSync(new URL('../app/+html.tsx', import.meta.url), 'utf8'), /interactive-widget=/, 'Static HTML must also parse without warnings on older Safari');
assert.match(readFileSync(new URL('./release-recovery.js', import.meta.url), 'utf8'), /interactive-widget=resizes-content/);
console.log('Android shared entry: fullscreen IME disabled by default, hidden navigation leaves no blank band, native and Chrome viewport resizing configured.');
