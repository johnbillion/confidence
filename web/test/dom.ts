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
