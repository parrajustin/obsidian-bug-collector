/**
 * Obsidian augments the DOM Element prototype with element-creation helpers
 * (`createEl`, `createDiv`, `empty`, …) that the plugin's UI code uses
 * everywhere. jsdom has none of them, so install equivalent shims before any
 * test runs. Guarded so node-environment test files can share the same setup
 * file without a DOM present.
 */

import {TextDecoder, TextEncoder} from 'util';
import {deserialize, serialize} from 'v8';

// jsdom lacks the web-standard TextEncoder/TextDecoder/structuredClone
// globals that the store and logger use (they exist in Obsidian's
// Electron/Capacitor runtimes and in plain node test environments).
if (typeof globalThis.TextEncoder === 'undefined') {
  (globalThis as any).TextEncoder = TextEncoder;
  (globalThis as any).TextDecoder = TextDecoder;
}
if (typeof globalThis.structuredClone === 'undefined') {
  (globalThis as any).structuredClone = (value: unknown) =>
    deserialize(serialize(value));
}

// jsdom has no CompressionStream/DecompressionStream; Obsidian's Electron and
// mobile webviews do. Borrow node's web-streams implementations so the
// packaging path is exercised under jsdom too.
if (typeof (globalThis as any).CompressionStream === 'undefined') {
  const webStreams = require('node:stream/web');
  (globalThis as any).CompressionStream = webStreams.CompressionStream;
  (globalThis as any).DecompressionStream = webStreams.DecompressionStream;
}

interface DomElementInfo {
  cls?: string | string[];
  text?: string;
}

if (typeof Element !== 'undefined') {
  const proto = Element.prototype as any;

  proto.createEl = function (tag: string, o?: DomElementInfo) {
    const el = document.createElement(tag);
    if (o?.cls) {
      const classes = Array.isArray(o.cls) ? o.cls : [o.cls];
      el.classList.add(...classes);
    }
    if (o?.text !== undefined) el.textContent = o.text;
    this.appendChild(el);
    return el;
  };

  proto.createDiv = function (o?: DomElementInfo) {
    return this.createEl('div', o);
  };

  proto.createSpan = function (o?: DomElementInfo) {
    return this.createEl('span', o);
  };

  proto.empty = function () {
    while (this.firstChild) this.removeChild(this.firstChild);
  };

  proto.addClass = function (...classes: string[]) {
    this.classList.add(...classes);
  };

  proto.removeClass = function (...classes: string[]) {
    this.classList.remove(...classes);
  };

  proto.setText = function (text: string) {
    this.textContent = text;
  };
}

export {};
