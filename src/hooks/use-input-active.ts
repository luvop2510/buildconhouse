import { useEffect, useState } from "react";
import { Keyboard, Platform } from "react-native";
import { flushInputRestoration } from "./flush-input-restoration";

const focusedInputs = new Set<symbol>();
const listeners = new Set<() => void>();

/** Native focus also covers external keyboards, which emit no keyboard event. */
export function reportInputFocus(input: symbol, focused: boolean) {
  if (focused) focusedInputs.add(input);
  else focusedInputs.delete(input);
  listeners.forEach(listener => listener());
}

const activityListeners = new Set<(active: boolean) => void>();
let active = false;
let stopTracking: (() => void) | undefined;

function publish(value: boolean) {
  if (value === active) return;
  active = value;
  activityListeners.forEach(listener => listener(active));
}

function isEditor(element: Element | null): element is HTMLElement {
  return element instanceof HTMLElement && element.matches([
    'input:not([type="hidden"],[type="button"],[type="submit"],[type="checkbox"],[type="radio"],[type="file"],[type="range"],[type="color"],[readonly],[disabled])',
    'textarea:not([readonly],[disabled])',
    '[contenteditable="true"],[contenteditable="plaintext-only"]',
  ].join(','));
}

function trackWebInput() {
  let editingElement: HTMLElement | null = null;
  let dismissedEditor: HTMLElement | null = null;
  const activePointers = new Set<number>();
  let restorePending = false;
  const update = () => {
    restorePending = false;
    const input = document.activeElement;
    editingElement = isEditor(input) ? input : null;
    publish(editingElement !== null && editingElement !== dismissedEditor);
  };
  let blurTimer: ReturnType<typeof setTimeout>;
  // A press can outlast the blur delay (especially while a scroll view
  // reveals its target). Keep chrome hidden until every pointer releases,
  // then let click/onPress settle before changing the content geometry.
  const afterBlur = () => {
    clearTimeout(blurTimer);
    restorePending = true;
    if (activePointers.size === 0) blurTimer = setTimeout(() => flushInputRestoration(update), 150);
  };
  const onPointerDown = (event: PointerEvent) => {
    activePointers.add(event.pointerId);
    clearTimeout(blurTimer);
  };
  const onPointerEnd = (event: PointerEvent) => {
    activePointers.delete(event.pointerId);
    if (restorePending && activePointers.size === 0) afterBlur();
  };
  const onWindowBlur = () => {
    activePointers.clear();
    if (restorePending) afterBlur();
  };
  const onFocus = () => {
    dismissedEditor = null;
    const element = document.activeElement;
    if (isEditor(element)) { clearTimeout(blurTimer); update(); }
    else afterBlur();
  };
  const onKeyboardClosed = () => {
    // Android Back can dismiss the keyboard while leaving the caret in place.
    dismissedEditor = editingElement;
    afterBlur();
  };
  document.addEventListener("forge:keyboard-open", onFocus);
  document.addEventListener("forge:keyboard-closed", onKeyboardClosed);
  document.addEventListener("focusin", onFocus);
  document.addEventListener("focusout", afterBlur);
  document.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("pointerup", onPointerEnd, true);
  window.addEventListener("pointercancel", onPointerEnd, true);
  window.addEventListener("blur", onWindowBlur);
  // WebKit can remove a focused modal input without emitting focusout.
  // Reconcile that removal with the same tap-settlement delay as a blur.
  const observer = new MutationObserver(() => {
    if (editingElement && !editingElement.isConnected) {
      editingElement = null;
      afterBlur();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  update();
  return () => {
    observer.disconnect();
    clearTimeout(blurTimer);
    document.removeEventListener("forge:keyboard-open", onFocus);
    document.removeEventListener("forge:keyboard-closed", onKeyboardClosed);
    document.removeEventListener("focusin", onFocus);
    document.removeEventListener("focusout", afterBlur);
    document.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("pointerup", onPointerEnd, true);
    window.removeEventListener("pointercancel", onPointerEnd, true);
    window.removeEventListener("blur", onWindowBlur);
    activePointers.clear();
  };
}

function trackNativeInput() {
  let keyboardVisible = Keyboard.isVisible?.() ?? false;
  const update = () => publish(keyboardVisible || focusedInputs.size > 0);
  const show = Keyboard.addListener("keyboardDidShow", () => { keyboardVisible = true; update(); });
  const hide = Keyboard.addListener("keyboardDidHide", () => { keyboardVisible = false; update(); });
  listeners.add(update);
  update();
  return () => { listeners.delete(update); show.remove(); hide.remove(); };
}

/** Share one editing session across navigation and actions, including input switches. */
export function useInputActive() {
  const [inputActive, setInputActive] = useState(false);
  useEffect(() => {
    activityListeners.add(setInputActive);
    stopTracking ??= Platform.OS === "web" ? trackWebInput() : trackNativeInput();
    setInputActive(active);
    return () => {
      activityListeners.delete(setInputActive);
      if (activityListeners.size === 0) {
        stopTracking?.();
        stopTracking = undefined;
        active = false;
      }
    };
  }, []);
  return inputActive;
}
