class FakeClassList {
  constructor() { this.values = new Set(); }
  add(...names) { names.forEach((name) => this.values.add(name)); }
  remove(...names) { names.forEach((name) => this.values.delete(name)); }
  contains(name) { return this.values.has(name); }
  toggle(name, force) {
    if (force === undefined ? !this.values.delete(name) : force) this.values.add(name);
    else this.values.delete(name);
  }
}

export class FakeNode {
  constructor() {
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.style = { setProperty() {} };
    this.classList = new FakeClassList();
    this.listeners = new Map();
    this.listenerCounts = new Map();
    this._innerHTML = '';
    this.textContent = '';
    this.attributes = new Map();
  }
  get innerHTML() { return this._innerHTML; }
  set innerHTML(value) {
    this._innerHTML = String(value);
    this.children = [];
  }
  append(...children) {
    for (const child of children) {
      child.parentNode = this;
      this.children.push(child);
    }
  }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  replaceChildren(...children) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.append(...children);
  }
  addEventListener(name, callback) {
    this.listeners.set(name, callback);
    this.listenerCounts.set(name, (this.listenerCounts.get(name) || 0) + 1);
  }
  dispatchEvent(event) {
    const result = this.listeners.get(event.type)?.(event);
    if (event.bubbles && !event.cancelBubble) this.parentNode?.dispatchEvent(event);
    return result;
  }
  click() {
    const event = {
      type: 'click',
      bubbles: true,
      cancelBubble: false,
      stopPropagation() { this.cancelBubble = true; },
    };
    return this.dispatchEvent(event);
  }
  querySelectorAll() { return []; }
  querySelector() { return null; }
  contains(node) {
    return Boolean(node && (node === this || this.children.some((child) => child.contains?.(node))));
  }
  remove() { this.removed = true; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
}

export const session = (id, dir = 'work', name = id, time = 'today') => ({ id, dir, name, time });

export function fixtureElement(tag, className, text) {
  const node = new FakeNode();
  node.className = className;
  node.textContent = text || '';
  return node;
}

export function clickProvider(filterRoot, id) {
  const button = filterRoot.children.find(child => child.dataset.provider === id);
  if (!button) throw new Error('Missing rendered provider filter: ' + id);
  return button.click();
}
