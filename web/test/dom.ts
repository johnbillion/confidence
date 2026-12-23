// Puts a happy-dom window's DOM on the global object, as a browser has it. Import this before
// anything that touches the DOM, including @testing-library.
import { Window } from 'happy-dom';

// Phone sized, so flows get the one-screen layout. The wide layout's flow widens it.
export const window = new Window({ url: 'https://box.tail1234.ts.net/', width: 412, height: 860 });

// Names Node also has that must be the DOM's, so events and files work with happy-dom's nodes.
// Everything else Node has (Object, timers, crypto, fetch) stays Node's: replacing those crashes it.
const DOM_OVERRIDES = ['Event', 'EventTarget', 'CustomEvent', 'MessageEvent', 'DOMException', 'Blob', 'File', 'FileReader', 'navigator', 'self'];
const g = globalThis as unknown as Record<string, unknown>;
for (const key of Object.getOwnPropertyNames(window)) {
  if (key in g && !DOM_OVERRIDES.includes(key)) continue;
  // Copies the descriptor, so getters (document, location) stay live.
  const d = Object.getOwnPropertyDescriptor(window, key);
  if (d) Object.defineProperty(g, key, { ...d, configurable: true });
}
g.window = window;

// URL stays Node's, whose object URLs only take Node's Blob. happy-dom's URL turns its own Blobs
// into Node's and calls Node's (this function, once replaced), so keep Node's for those.
const nodeCreateObjectURL = URL.createObjectURL;
URL.createObjectURL = (obj: Blob) => (obj instanceof window.Blob ? window.URL.createObjectURL(obj as never) : nodeCreateObjectURL(obj));

// happy-dom has no popover implementation. This shim models state and dismissal only;
// browser tests cover the native top layer, anchor positioning and event behavior.
const popovers = new Set<HTMLElement>();
const pendingToggles = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
function togglePopover(el: HTMLElement, open: boolean) {
  if (popovers.has(el) === open) return;
  if (open) popovers.add(el);
  else popovers.delete(el);
  clearTimeout(pendingToggles.get(el));
  pendingToggles.set(el, setTimeout(() => {
    const event = new window.Event('toggle');
    Object.defineProperty(event, 'newState', { value: open ? 'open' : 'closed' });
    el.dispatchEvent(event as unknown as Event);
  }, 0));
}
Object.assign(window.HTMLElement.prototype, {
  showPopover(this: HTMLElement) {
    for (const el of popovers) togglePopover(el, false);
    togglePopover(this, true);
  },
  hidePopover(this: HTMLElement) {
    togglePopover(this, false);
  },
});
window.document.addEventListener('pointerdown', (event) => {
  for (const el of popovers) {
    if (!el.contains(event.target as unknown as Node)) togglePopover(el, false);
  }
});
window.document.addEventListener('keydown', (event) => {
  if ((event as unknown as KeyboardEvent).key === 'Escape') {
    for (const el of popovers) togglePopover(el, false);
  }
});
