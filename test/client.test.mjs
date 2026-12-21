import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const allHooks = [];
afterEach(() => {
  for (const hooks of allHooks.splice(0)) hooks.runCleanups();
  delete globalThis.fetch;
});
const source = readFileSync(join(root, 'client.js'), 'utf8');

/** A hook-capable stand-in for React that renders plain element trees. */
function fakeReact() {
  let slots = [];
  let cursor = 0;
  const hooks = {
    reset() {
      slots = [];
      cursor = 0;
    },
    rewind() {
      cursor = 0;
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      const set = (value) => {
        slots[index] = typeof value === 'function' ? value(slots[index]) : value;
      };
      return [slots[index], set];
    },
    useMemo(factory) {
      return factory();
    },
    cleanups: [],
    useEffect(effect, deps) {
      const index = cursor++;
      const last = slots[index];
      if (last !== undefined && deps !== undefined && deps.length === last.length && deps.every((d, i) => Object.is(d, last[i]))) return;
      slots[index] = deps ?? [];
      const cleanup = effect();
      if (typeof cleanup === 'function') hooks.cleanups.push(cleanup);
    },
    runCleanups() {
      for (const cleanup of hooks.cleanups.splice(0)) cleanup();
    },
  };
  const createElement = (type, props, ...children) => {
    const kids = children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false);
    if (typeof type === 'function') return type({ ...(props ?? {}), ...(kids.length ? { children: kids.length === 1 ? kids[0] : kids } : {}) });
    return { type, props: props ?? {}, children: kids };
  };
  const react = { createElement, useState: hooks.useState, useRef: hooks.useRef, useEffect: hooks.useEffect, useMemo: hooks.useMemo };
  allHooks.push(hooks);
  return { React: react, hooks };
}

async function loadClient({ modules = {} } = {}) {
  const { React, hooks } = fakeReact();
  let factory;
  globalThis.window = {
    __ModuleLoader__: {
      load({ id, factory: make }) {
        assert.equal(id, '@tsua2/dsh-images');
        factory = make;
      },
    },
  };
  new Function('source', `${source}\n//# sourceURL=client.js`)(source);
  const exports = factory((name) => {
    if (name === 'react') return React;
    if (name in modules) return modules[name];
    throw new Error(`unexpected require ${name}`);
  });
  return { exports, hooks };
}

function fakeContext({ services = {} } = {}) {
  const seen = { slots: [], locale: null, decorations: [], selected: [], definitions: [] };
  const layout = {
    selectPanel(id) {
      seen.selected.push(id);
    },
  };
  const all = { layout, ...services };
  const ctx = {
    get: (name) => all[name],
    inject(names, callback) {
      seen.injected = [...(seen.injected ?? []), ...names];
      callback({
        effect: (fn) => fn(),
        commandUi: {
          decorate(decoration) {
            seen.decorations.push(decoration);
            return () => {};
          },
        },
      });
    },
    effect: (fn) => fn(),
    uiConversation: {
      events: {
        register(definition) {
          seen.definitions.push(definition);
          return () => {};
        },
      },
    },
    locale: {
      register(ns, dict) {
        seen.locale = { ns, dict };
        return () => {};
      },
    },
    slots: {
      inject: (_key, callback) => callback(),
      register(options, component) {
        seen.slots.push({ options, component });
        return () => {};
      },
    },
  };
  return { ctx, seen };
}

function collect(node, out = []) {
  if (node === null || node === undefined) return out;
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node));
    return out;
  }
  for (const child of node.children ?? []) collect(child, out);
  return out;
}
function findAll(node, pred, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, pred, out);
    return out;
  }
  if (pred(node)) out.push(node);
  for (const child of node.children ?? []) findAll(child, pred, out);
  return out;
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test('the client registers the tool view, the panel icon, the panel and /images', async () => {
  const { exports } = await loadClient();
  assert.deepEqual(exports.inject, ['slots', 'locale', 'uiConversation']);
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const names = seen.slots.map((s) => [s.options.name, s.options.key ?? s.options.id]);
  assert.deepEqual(names, [
    ['tool.call.toolview', 'generate_image'],
    ['conversation.chat.node', 'images-result'],
    ['sidebar.panellist', 'images'],
    ['main', 'images'],
    ['conversation.input.right', 'images-model'],
  ]);
  assert.equal(seen.slots[2].options.label(), 'Images');
  assert.equal(seen.slots[4].options.label(), 'Image model');
  assert.equal(seen.locale.ns, 'images');
  assert.deepEqual(Object.keys(seen.locale.dict.zh).sort(), Object.keys(seen.locale.dict.en).sort());
  assert.deepEqual(seen.injected, ['remote', 'remote.pluginManager', 'remoteAccess', 'commandUi']);
  const [decoration] = seen.decorations;
  assert.equal(decoration.name, 'images');
  assert.equal(decoration.available(), true);
  decoration.ui.run({});
  assert.deepEqual(seen.selected, ['images']);
  // The glyph takes the owner's size and marks the active panel.
  const glyph = seen.slots[2].component({ size: 20, active: true });
  assert.equal(glyph.props.width, 20);
});

test('the tool view shows the prompt while generating, then the picture from the gallery', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const view = seen.slots.find((s) => s.options.name === 'tool.call.toolview').component;

  hooks.reset();
  let tree = view({ phase: 'start', block: { callId: 'c1', name: 'generate_image', argsRaw: '{"prompt":"a red circle"}' } });
  let text = collect(tree).join(' ');
  assert.match(text, /Image/);
  assert.match(text, /generating…/);
  assert.match(text, /a red circle/);
  assert.equal(findAll(tree, (n) => n.props['data-dsh-images-pending']).length, 1);
  assert.equal(findAll(tree, (n) => n.type === 'img').length, 0);

  hooks.reset();
  const attachment = { attachmentId: 'sha256:abc', mediaType: 'image/png', bytes: 10, width: 1024, height: 1536 };
  tree = view({
    phase: 'result',
    loadImage: () => Promise.resolve('blob:never-used'),
    block: {
      kind: 'tool-result',
      callId: 'c1',
      name: 'generate_image',
      call: { name: 'generate_image', argsRaw: '{"prompt":"a red circle"}' },
      content: [{ type: 'text', text: 'Generated 1 image' }, { type: 'image', attachment }],
      isError: false,
      meta: { ids: ['k1-abc'], prompt: 'a red circle', model: 'gpt-image-1' },
    },
  });
  const [img] = findAll(tree, (n) => n.type === 'img');
  assert.equal(img.props.src, '/__dsh_images/file/k1-abc');
  assert.equal(img.props.alt, 'a red circle');
  assert.match(collect(tree).join(' '), /gpt-image-1/);
  const tile = findAll(tree, (n) => n.props['data-dsh-images-tile'] === 'k1-abc')[0];
  const ratio = findAll(tile, (n) => n.props.style?.aspectRatio)[0];
  assert.equal(ratio.props.style.aspectRatio, '1024 / 1536');

  // Clicking the picture opens the lightbox; Escape is wired, the download button is there.
  ratio.props.onClick();
  hooks.rewind();
  tree = view({ phase: 'result', block: { kind: 'tool-result', callId: 'c1', call: { argsRaw: '{"prompt":"a red circle"}' }, content: [{ type: 'image', attachment }], isError: false, meta: { ids: ['k1-abc'] } } });
  const box = findAll(tree, (n) => n.props['data-dsh-images-lightbox'])[0];
  assert.ok(box, 'the lightbox is open');
  assert.ok(findAll(box, (n) => n.props['aria-label'] === 'Download').length === 1);
  // Already in its conversation: no way "back" to it.
  assert.equal(findAll(box, (n) => n.props['data-dsh-images-open-session'] !== undefined).length, 0);
});

test('an animated result shows the GIF from the gallery at its own size, not the sheet attachment\'s', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const view = seen.slots.find((s) => s.options.name === 'tool.call.toolview').component;
  hooks.reset();
  const sheet = { attachmentId: 'sha256:sheet', mediaType: 'image/png', bytes: 10, width: 1024, height: 1024 };
  const tree = view({
    phase: 'result',
    block: {
      kind: 'tool-result',
      callId: 'g1',
      call: { argsRaw: '{"prompt":"a cat chasing yarn","frames":16}' },
      content: [{ type: 'image', attachment: sheet }],
      isError: false,
      meta: { ids: ['k2-gif'], media: [{ mediaType: 'image/gif', width: 240, height: 240, frames: 16 }], prompt: 'a cat chasing yarn', model: 'gpt-image-2' },
    },
  });
  const [img] = findAll(tree, (n) => n.type === 'img');
  assert.equal(img.props.src, '/__dsh_images/file/k2-gif');
  const tile = findAll(tree, (n) => n.props['data-dsh-images-tile'] === 'k2-gif')[0];
  assert.equal(findAll(tile, (n) => n.props.style?.aspectRatio)[0].props.style.aspectRatio, '240 / 240');
});

test('the viewer zooms with its buttons, the wheel and the keyboard, and pans when zoomed', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const view = seen.slots.find((s) => s.options.name === 'tool.call.toolview').component;
  const attachment = { attachmentId: 'sha256:z', mediaType: 'image/png', bytes: 10, width: 800, height: 600 };
  const props = { phase: 'result', block: { kind: 'tool-result', callId: 'z1', call: { argsRaw: '{"prompt":"p"}' }, content: [{ type: 'image', attachment }], isError: false, meta: { ids: ['z1'] } } };
  const listeners = {};
  globalThis.document = {
    body: { style: {} },
    addEventListener: (type, fn) => void (listeners[type] = fn),
    removeEventListener: () => {},
  };
  try {
    hooks.reset();
    let tree = view(props);
    findAll(tree, (n) => n.props['data-dsh-images-tile'] === 'z1').flatMap((t) => findAll(t, (n) => n.props.role === 'button'))[0].props.onClick();
    const render = () => {
      hooks.rewind();
      tree = view(props);
      const box = findAll(tree, (n) => n.props['data-dsh-images-lightbox'])[0];
      return { box, img: findAll(box, (n) => n.type === 'img')[0], bar: findAll(box, (n) => n.props['data-dsh-images-zoom'])[0] };
    };
    const ev = { stopPropagation() {}, preventDefault() {} };
    let { img, bar } = render();
    assert.match(img.props.style.transform, /scale\(1\)/);
    assert.match(collect(bar).join(' '), /100%/);

    findAll(bar, (n) => n.props['aria-label'] === 'Zoom in (+, wheel)')[0].props.onClick(ev);
    ({ img, bar } = render());
    assert.match(img.props.style.transform, /scale\(1\.25\)/);
    assert.match(collect(bar).join(' '), /125%/);
    assert.equal(img.props.style.cursor, 'grab');

    // Dragging pans the zoomed picture.
    img.props.onPointerDown({ ...ev, button: 0, pointerId: 1, clientX: 10, clientY: 10, currentTarget: {} });
    img.props.onPointerMove({ pointerId: 1, clientX: 40, clientY: 30 });
    img.props.onPointerUp({ pointerId: 1 });
    ({ img } = render());
    assert.match(img.props.style.transform, /translate\(30px, 20px\) scale\(1\.25\)/);

    // Keyboard: + zooms, 0 fits; zooming out never goes below half.
    listeners.keydown({ key: '+', ...ev });
    ({ bar } = render());
    assert.match(collect(bar).join(' '), /156%/);
    listeners.keydown({ key: '0', ...ev });
    ({ img } = render());
    assert.equal(img.props.style.transform, 'translate(0px, 0px) scale(1)');
    for (let i = 0; i < 10; i += 1) listeners.keydown({ key: '-', ...ev });
    ({ bar } = render());
    assert.match(collect(bar).join(' '), /50%/);

    // The fit button resets; the wheel zooms through a native, non-passive listener.
    findAll(bar, (n) => n.props['aria-label'] === 'Fit to screen (0)')[0].props.onClick(ev);
    const { box } = render();
    const stage = findAll(box, (n) => n.props['data-dsh-images-stage'])[0];
    let wheel;
    let options;
    stage.props.ref({ addEventListener: (type, fn, opts) => { wheel = fn; options = opts; }, removeEventListener() {}, querySelector: () => null });
    assert.deepEqual(options, { passive: false });
    let prevented = false;
    wheel({ deltaY: -200, deltaMode: 0, ctrlKey: false, clientX: 0, clientY: 0, preventDefault: () => { prevented = true; } });
    assert.ok(prevented);
    ({ bar } = render());
    assert.match(collect(bar).join(' '), /135%/);
  } finally {
    hooks.runCleanups();
    delete globalThis.document;
  }
});

test('the viewer keeps the prompt in a panel on the right that copies and folds away, and a right-click copies the picture', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const view = seen.slots.find((s) => s.options.name === 'tool.call.toolview').component;
  const attachment = { attachmentId: 'sha256:r', mediaType: 'image/png', bytes: 10, width: 800, height: 600 };
  const props = { phase: 'result', block: { kind: 'tool-result', callId: 'r1', call: { argsRaw: '{"prompt":"a long prompt"}' }, content: [{ type: 'image', attachment }], isError: false, meta: { ids: ['r1'], prompt: 'a long prompt', model: 'gpt-image-1' } } };
  const stored = {};
  globalThis.localStorage = { getItem: (k) => stored[k] ?? null, setItem: (k, v) => void (stored[k] = String(v)) };
  const texts = [];
  const pictures = [];
  globalThis.ClipboardItem = class {
    constructor(items) {
      this.items = items;
    }
  };
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text) => void texts.push(text), write: async (items) => void pictures.push(await items[0].items['image/png']) },
  });
  globalThis.fetch = async (url) => ({ ok: true, blob: async () => ({ type: 'image/png', from: url }) });
  const ev = { stopPropagation() {}, preventDefault() {}, clientX: 100, clientY: 120 };
  try {
    hooks.reset();
    let tree = view(props);
    findAll(tree, (n) => n.props['data-dsh-images-tile'] === 'r1').flatMap((t) => findAll(t, (n) => n.props.role === 'button'))[0].props.onClick();
    const render = () => {
      hooks.rewind();
      tree = view(props);
      return findAll(tree, (n) => n.props['data-dsh-images-lightbox'])[0];
    };
    let box = render();
    // Open by default, with the prompt, a copy button and the meta line; nothing under the picture.
    let panel = findAll(box, (n) => n.props['data-dsh-images-prompt-panel'])[0];
    assert.ok(panel, 'the prompt panel is open');
    assert.deepEqual(collect(findAll(panel, (n) => n.props['data-dsh-images-prompt'])[0]), ['a long prompt']);
    assert.match(collect(panel).join(' '), /gpt-image-1/);
    findAll(panel, (n) => n.props['data-dsh-images-copy-prompt'])[0].props.onClick(ev);
    assert.deepEqual(texts, ['a long prompt']);
    box = render();
    assert.match(collect(findAll(box, (n) => n.props['data-dsh-images-copy-prompt'])[0]).join(' '), /Copied/);

    // It folds away, and stays folded the next time.
    findAll(box, (n) => n.props['aria-label'] === 'Hide the prompt (I)')[0].props.onClick(ev);
    box = render();
    assert.equal(findAll(box, (n) => n.props['data-dsh-images-prompt-panel']).length, 0);
    assert.ok(findAll(box, (n) => n.props['data-dsh-images-show-prompt'])[0]);
    assert.equal(stored['dsh-images:viewer-prompt'], 'closed');

    // A right-click on the picture offers copy, download and the prompt; copying puts a PNG on the clipboard.
    findAll(box, (n) => n.type === 'img')[0].props.onContextMenu(ev);
    box = render();
    const menu = findAll(tree, (n) => n.props['data-dsh-images-context-menu'])[0];
    assert.deepEqual(collect(menu), ['Copy image', 'Download', 'Copy prompt']);
    findAll(menu, (n) => n.props.role === 'menuitem')[0].props.onClick(ev);
    await flush();
    await flush();
    assert.deepEqual(pictures, [{ type: 'image/png', from: '/__dsh_images/file/r1' }]);
    box = render();
    assert.ok(box, 'the viewer stays open');
    assert.equal(findAll(tree, (n) => n.props['data-dsh-images-context-menu']).length, 0);
    assert.deepEqual(collect(findAll(tree, (n) => n.props['data-dsh-images-flash'])[0]), ['Image copied']);

    // The tile takes a right-click too.
    box.props.onClick();
    hooks.rewind();
    tree = view(props);
    findAll(tree, (n) => n.props['data-dsh-images-tile'] === 'r1').flatMap((t) => findAll(t, (n) => n.props.role === 'button'))[0].props.onContextMenu(ev);
    hooks.rewind();
    tree = view(props);
    assert.deepEqual(collect(findAll(tree, (n) => n.props['data-dsh-images-context-menu'])[0]), ['Download', 'Copy image', 'Copy prompt']);
  } finally {
    hooks.runCleanups();
    delete globalThis.localStorage;
    delete globalThis.ClipboardItem;
    delete globalThis.navigator.clipboard;
  }
});

test('a GIF from a model not known to support it says so under the picture', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const view = seen.slots.find((s) => s.options.name === 'tool.call.toolview').component;
  const block = (meta) => ({ phase: 'result', block: { kind: 'tool-result', callId: 'w1', call: { argsRaw: '{"prompt":"p","frames":4}' }, content: [], isError: false, meta: { ids: ['w1'], media: [{ mediaType: 'image/gif', width: 10, height: 10, frames: 4 }], prompt: 'p', ...meta } } });
  hooks.reset();
  let tree = view(block({ model: 'flux-pro', gifUnverified: true }));
  const warning = findAll(tree, (n) => n.props['data-dsh-images-gif-warning'])[0];
  assert.ok(warning);
  assert.match(collect(warning).join(''), /flux-pro is not known to support GIF frames/);
  hooks.reset();
  tree = view(block({ model: 'gpt-image-2.6-sunburst' }));
  assert.equal(findAll(tree, (n) => n.props['data-dsh-images-gif-warning']).length, 0);
});

test('a failed call shows the error, and a result without gallery ids falls back to the attachment loader', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const view = seen.slots.find((s) => s.options.name === 'tool.call.toolview').component;
  hooks.reset();
  let tree = view({ phase: 'result', block: { kind: 'tool-result', callId: 'c2', call: { argsRaw: '{"prompt":"x"}' }, content: [{ type: 'text', text: 'Error: provider answered 503' }], isError: true } });
  assert.match(collect(tree).join(' '), /provider answered 503/);

  hooks.reset();
  const attachment = { attachmentId: 'sha256:abc', mediaType: 'image/png', bytes: 10, width: 2, height: 2 };
  const loadImage = Object.assign(() => Promise.resolve('blob:loaded'), { peek: () => undefined });
  const props = { phase: 'result', loadImage, block: { kind: 'tool-result', callId: 'c3', call: { argsRaw: '{}' }, content: [{ type: 'image', attachment }], isError: false, meta: {} } };
  tree = view(props);
  assert.match(collect(tree).join(' '), /loading…/);
  await flush();
  hooks.rewind();
  tree = view(props);
  assert.equal(findAll(tree, (n) => n.type === 'img')[0].props.src, 'blob:loaded');
});

test('the gallery panel lists the newest images first, enlarges one, and removes one', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const posts = [];
  const items = [
    { id: 'b', url: '/__dsh_images/file/b', mediaType: 'image/png', width: 1536, height: 1024, prompt: 'second', model: 'gpt-image-1', createdAt: Date.now() - 5000 },
    { id: 'a', url: '/__dsh_images/file/a', mediaType: 'image/png', width: 1024, height: 1024, prompt: 'first', model: 'gpt-image-1', createdAt: Date.now() - 86_400_000 * 2 },
  ];
  globalThis.fetch = async (url, init) => {
    if (init?.method === 'POST') {
      posts.push({ url: String(url), body: JSON.parse(init.body) });
      return { ok: true, json: async () => ({ ok: true }) };
    }
    return { ok: true, json: async () => ({ items, hasMore: false, total: 2 }) };
  };
  hooks.reset();
  let tree = panel({});
  assert.match(collect(tree).join(' '), /…/);
  await flush();
  hooks.rewind();
  tree = panel({});
  let text = collect(tree).join(' ');
  assert.match(text, /Images/);
  assert.match(text, /2 images/);
  assert.match(text, /second.*first/s);
  assert.match(text, /just now/);
  assert.match(text, /2 d ago/);
  const imgs = findAll(tree, (n) => n.type === 'img').map((n) => n.props.src);
  assert.deepEqual(imgs, ['/__dsh_images/file/b', '/__dsh_images/file/a']);

  // Enlarge the second tile, then step to the first with the arrow.
  const tiles = findAll(tree, (n) => n.props['data-dsh-images-tile']);
  findAll(tiles[1], (n) => n.props.role === 'button')[0].props.onClick();
  hooks.rewind();
  tree = panel({});
  let box = findAll(tree, (n) => n.props['data-dsh-images-lightbox'])[0];
  assert.ok(box);
  assert.equal(findAll(box, (n) => n.type === 'img')[0].props.src, '/__dsh_images/file/a');
  assert.match(collect(box).join(' '), /2 \/ 2/);
  findAll(box, (n) => n.props['aria-label'] === 'Previous')[0].props.onClick({ stopPropagation() {} });
  hooks.rewind();
  tree = panel({});
  box = findAll(tree, (n) => n.props['data-dsh-images-lightbox'])[0];
  assert.equal(findAll(box, (n) => n.type === 'img')[0].props.src, '/__dsh_images/file/b');
  box.props.onClick();

  // The corner menu of a tile offers download, copy and remove; remove posts to the host.
  hooks.rewind();
  tree = panel({});
  const tile = findAll(tree, (n) => n.props['data-dsh-images-tile'] === 'b')[0];
  const ev = { stopPropagation() {}, currentTarget: { getBoundingClientRect: () => ({ right: 240, top: 80, bottom: 108 }) } };
  findAll(tile, (n) => n.props['aria-label'] === 'More')[0].props.onClick(ev);
  hooks.rewind();
  tree = panel({});
  const menu = findAll(tree, (n) => n.props['data-dsh-images-context-menu'])[0];
  assert.deepEqual(collect(menu), ['Download', 'Copy image', 'Copy prompt', 'Make one like this', 'Make a recipe template', 'Save as a recipe, as is', 'Download with its recipe', 'Remove from gallery']);
  // A template is the model's to make; with no conversation to start, its message is copied.
  const copied = [];
  Object.defineProperty(globalThis.navigator, 'clipboard', { configurable: true, value: { writeText: async (text) => void copied.push(text) } });
  findAll(menu, (n) => n.props.role === 'menuitem')[4].props.onClick(ev);
  await flush();
  delete globalThis.navigator.clipboard;
  assert.equal(copied.length, 1);
  assert.match(copied[0], /^Make this gallery picture a reusable recipe of mine \(recipe: image:b\): read its prompt with image_recipes get, .*blanks like \{\{name\}\}.*image_recipes save and fromImage "b"/);
  findAll(menu, (n) => n.props.role === 'menuitem').at(-1).props.onClick(ev);
  await flush();
  assert.deepEqual(posts, [{ url: '/__dsh_images/delete', body: { id: 'b' } }]);
  hooks.rewind();
  tree = panel({});
  assert.match(collect(tree).join(' '), /1 images/);
  assert.match(collect(tree).join(' '), /Copied the message/);
  assert.equal(findAll(tree, (n) => n.type === 'img').length, 1);
});

test('the ⋯ menu of a tile opens outside the tile, which clips what hangs over it, and stays inside the window', async () => {
  const createPortal = (node, container) => ({ type: 'portal', props: { container }, children: [node] });
  const { exports, hooks } = await loadClient({ modules: { 'react-dom': { createPortal } } });
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const items = [{ id: 'wide', url: '/__dsh_images/file/wide', mediaType: 'image/png', width: 1536, height: 640, prompt: 'a wide one', model: 'gpt-image-1', createdAt: Date.now() }];
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ items, hasMore: false, total: 1 }) });
  const body = { style: {} };
  globalThis.document = { body, addEventListener() {}, removeEventListener() {} };
  const keys = [];
  Object.assign(globalThis.window, {
    innerWidth: 1000,
    innerHeight: 800,
    addEventListener: (type, fn) => void (type === 'keydown' && keys.push(fn)),
    removeEventListener: (type, fn) => void (keys.includes(fn) && keys.splice(keys.indexOf(fn), 1)),
  });
  const ev = { stopPropagation() {}, preventDefault() {} };
  try {
    hooks.reset();
    panel({});
    await flush();
    const render = () => {
      hooks.rewind();
      const tree = panel({});
      const tile = findAll(tree, (n) => n.props['data-dsh-images-tile'] === 'wide')[0];
      const more = findAll(tile, (n) => n.props['aria-label'] === 'More')[0];
      const controls = findAll(tile, (n) => n.props.style?.opacity !== undefined && n.children.includes(more))[0];
      return { tile, more, controls, menu: findAll(tile, (n) => n.props.role === 'menu')[0] };
    };
    /** Click ⋯ with the button at `top` and its right edge at `right`. */
    const click = (right, top) => {
      render().more.props.onClick({ ...ev, currentTarget: { getBoundingClientRect: () => ({ left: right - 28, right, top, bottom: top + 28, width: 28, height: 28 }) } });
      return render();
    };

    const start = render();
    assert.equal(start.menu, undefined);
    start.tile.props.onMouseEnter();
    let { tile, controls, menu } = click(588, 100);
    assert.equal(collect(menu).length, 8);
    const [portal] = findAll(tile, (n) => n.type === 'portal' && findAll(n, (m) => m === menu).length > 0);
    assert.equal(tile.props.style.overflow, 'hidden');
    assert.ok(portal, 'the menu is not inside the tile');
    assert.equal(portal.props.container, body);
    // Under the button, its right edge on the button's; the button stays in sight.
    assert.equal(menu.props.style.position, 'fixed');
    assert.equal(menu.props.style.top, 132);
    assert.equal(menu.props.style.right, 1000 - 588);
    assert.equal(controls.props.style.opacity, 1);

    // The button again, a click anywhere else and Escape each close it; the controls go
    // with it, as no leave is reported for a pointer that was on the menu's layer.
    ({ controls, menu } = click(588, 100));
    assert.equal(menu, undefined);
    assert.equal(controls.props.style.opacity, 0);
    ({ tile } = click(588, 100));
    findAll(tile, (n) => n.props['data-dsh-images-context-layer'])[0].props.onClick(ev);
    assert.equal(render().menu, undefined);
    assert.ok(click(588, 100).menu);
    keys.at(-1)({ ...ev, key: 'Escape' });
    assert.equal(render().menu, undefined);

    // Above the button near the bottom of the window, and never past an edge.
    const height = 8 * 32 + 10;
    assert.equal(click(588, 700).menu.props.style.top, 700 - 4 - height);
    click(588, 700);
    ({ menu } = click(100, 100));
    assert.equal(1000 - menu.props.style.right - menu.props.style.minWidth, 4);
    click(100, 100);
    globalThis.window.innerHeight = 300;
    assert.equal(click(588, 150).menu.props.style.top, 4);
  } finally {
    hooks.runCleanups();
    delete globalThis.document;
  }
});

test('the gallery viewer opens the conversation a picture came from, and says why when it cannot', async () => {
  const { exports, hooks } = await loadClient();
  const opened = [];
  const unarchiving = [];
  const archived = new Set(['shelved']);
  let refuseUnarchive = false;
  const services = {
    uiWorkspace: {
      openSession(id) {
        if (id === 'refused') throw new Error(`sessions.retain: unknown session ${id}`);
        opened.push(id);
      },
      async unarchiveSession(id) {
        unarchiving.push(id);
        if (refuseUnarchive) throw new Error('workspace session unarchive failed: denied');
        archived.delete(id);
      },
    },
    sessions: {
      list: {
        getSnapshot: () => ({
          phase: 'ready',
          ids: ['live', 'shelved', 'refused'],
          byId: {
            live: { id: 'live', displayTitle: 'Poster ideas' },
            shelved: { id: 'shelved', displayTitle: 'Old logos' },
            refused: { id: 'refused', displayTitle: 'refused' },
            // A subagent the catalog lists under an archived session.
            child: { id: 'child', displayTitle: 'child', origin: 'subagent', parentId: 'shelved' },
          },
        }),
      },
    },
    workspaces: { list: { getSnapshot: () => ({ phase: 'ready', state: 'ready', archivedSessionIds: [...archived] }) } },
  };
  const { ctx, seen } = fakeContext({ services });
  exports.apply(ctx);
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const item = (id, sessionId) => ({ id, url: `/__dsh_images/file/${id}`, mediaType: 'image/png', width: 1024, height: 1024, prompt: id, model: 'gpt-image-1', ...(sessionId === undefined ? {} : { sessionId }) });
  const items = [item('a', 'live'), item('b', 'shelved'), item('c', 'child'), item('d', 'deleted'), item('e', 'refused'), item('f')];
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ items, hasMore: false, total: items.length }) });
  hooks.reset();
  panel({});
  await flush();

  const view = (index) => {
    hooks.rewind();
    let tree = panel({});
    if (!findAll(tree, (n) => n.props['data-dsh-images-lightbox'])[0]) {
      const tile = findAll(tree, (n) => n.props['data-dsh-images-tile'] === items[index].id)[0];
      findAll(tile, (n) => n.props.role === 'button')[0].props.onClick();
      hooks.rewind();
      tree = panel({});
    }
    return findAll(tree, (n) => n.props['data-dsh-images-lightbox'])[0];
  };
  const button = (box) => findAll(box, (n) => n.props['data-dsh-images-open-session'] !== undefined)[0];
  const press = (box) => button(box).props.onClick({ stopPropagation() {} });
  const toast = (box) => findAll(box, (n) => n.props['data-dsh-images-toast'])[0];
  const action = (box) => findAll(toast(box), (n) => n.props['data-dsh-images-toast-action'])[0];

  // An archived conversation stays shut; the viewer says why and offers to unarchive it.
  let box = view(1);
  assert.equal(button(box).props.title, 'Open the conversation it was drawn in: Old logos');
  press(box);
  box = view(1);
  assert.ok(box, 'the viewer stays open');
  assert.match(collect(toast(box)).join(' '), /archived\. Unarchive it to open it/);
  assert.deepEqual(collect(action(box)), ['Unarchive and open']);
  assert.deepEqual(opened, []);
  // White on dark in every theme: a light theme's dark label vanished on the viewer's backdrop.
  for (const { style } of [toast(box).props, action(box).props]) {
    assert.equal(style.color, '#fff');
    assert.doesNotMatch(style.background, /var\(/);
  }

  // The Host refusing the unarchive says so, after showing that it is working on it.
  refuseUnarchive = true;
  action(box).props.onClick({ stopPropagation() {} });
  box = view(1);
  assert.deepEqual(collect(action(box)), ['Unarchiving…']);
  assert.equal(action(box).props.disabled, true);
  await flush();
  box = view(1);
  assert.match(collect(toast(box)).join(' '), /Could not unarchive it/);
  assert.equal(action(box), undefined);
  assert.deepEqual(unarchiving, ['shelved']);
  assert.deepEqual(opened, []);
  refuseUnarchive = false;

  // So does a subagent that ran under it; stepping on clears the last notice first.
  findAll(box, (n) => n.props['aria-label'] === 'Next')[0].props.onClick({ stopPropagation() {} });
  box = view(2);
  assert.equal(toast(box), undefined);
  press(box);
  assert.match(collect(toast(view(2))).join(' '), /archived/);

  // A conversation the list no longer has, or one the Harness refuses, is gone.
  findAll(view(2), (n) => n.props['aria-label'] === 'Next')[0].props.onClick({ stopPropagation() {} });
  press(view(3));
  assert.match(collect(toast(view(3))).join(' '), /no longer exists/);
  findAll(view(3), (n) => n.props['aria-label'] === 'Next')[0].props.onClick({ stopPropagation() {} });
  press(view(4));
  assert.match(collect(toast(view(4))).join(' '), /no longer exists/);

  // A picture with no conversation recorded gets no button.
  findAll(view(4), (n) => n.props['aria-label'] === 'Next')[0].props.onClick({ stopPropagation() {} });
  assert.equal(button(view(5)), undefined);
  view(5).props.onClick();

  // A live one opens through the sidebar's navigation, and the viewer closes.
  box = view(0);
  assert.equal(toast(box), undefined);
  press(box);
  assert.deepEqual(opened, ['live']);
  hooks.rewind();
  assert.equal(findAll(panel({}), (n) => n.props['data-dsh-images-lightbox'])[0], undefined);

  // Unarchive and open on a subagent's picture unarchives the session it ran under, then opens the subagent.
  box = view(2);
  press(box);
  action(view(2)).props.onClick({ stopPropagation() {} });
  await flush();
  assert.deepEqual(unarchiving, ['shelved', 'shelved']);
  assert.deepEqual([...archived], []);
  assert.deepEqual(opened, ['live', 'child']);
  hooks.rewind();
  assert.equal(findAll(panel({}), (n) => n.props['data-dsh-images-lightbox'])[0], undefined);

  // A Harness that cannot unarchive from here still says why, without the button.
  archived.add('shelved');
  delete services.uiWorkspace.unarchiveSession;
  box = view(1);
  press(box);
  box = view(1);
  assert.match(collect(toast(box)).join(' '), /archived/);
  assert.equal(action(box), undefined);
});

test('a Harness without Workspace navigation shows no open-conversation button', async () => {
  // A Harness without the Workspace navigation service: no button in the gallery.
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const items = [{ id: 'a', url: '/__dsh_images/file/a', mediaType: 'image/png', width: 8, height: 8, prompt: 'a', sessionId: 'live' }];
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ items, hasMore: false, total: 1 }) });
  hooks.reset();
  panel({});
  await flush();
  hooks.rewind();
  const tile = findAll(panel({}), (n) => n.props['data-dsh-images-tile'] === 'a')[0];
  findAll(tile, (n) => n.props.role === 'button')[0].props.onClick();
  hooks.rewind();
  const box = findAll(panel({}), (n) => n.props['data-dsh-images-lightbox'])[0];
  assert.ok(box);
  assert.equal(findAll(box, (n) => n.props['data-dsh-images-open-session'] !== undefined).length, 0);
  assert.ok(findAll(box, (n) => n.props['aria-label'] === 'Download').length > 0);
});

test('an empty gallery says how it fills; an unreachable host says so', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ items: [], hasMore: false, total: 0 }) });
  hooks.reset();
  panel({});
  await flush();
  hooks.rewind();
  assert.match(collect(panel({})).join(' '), /No images yet/);
  hooks.runCleanups();

  globalThis.fetch = async () => ({ ok: false });
  hooks.reset();
  panel({});
  await flush();
  hooks.rewind();
  assert.match(collect(panel({})).join(' '), /not reachable/);
});

test('a generate_image result gets its own row at turn level, outside the process fold', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const [definition] = seen.definitions;
  assert.equal(definition.kind, 'images-result');

  // Another tool's call and result are not ours.
  assert.equal(definition.match({ type: 'tool/call', seq: 1, data: { callId: 'x1', name: 'bash' } }), null);
  assert.equal(definition.match({ type: 'tool/result', surfaceOp: 'append', seq: 2, data: { message: { source: { callId: 'x1' }, content: [] } } }), null);
  // Ours: the call is remembered, the result matched.
  assert.equal(definition.match({ type: 'tool/call', seq: 3, data: { callId: 'c1', name: 'generate_image' } }), null);
  const attachment = { attachmentId: 'sha256:abc', mediaType: 'image/png', bytes: 10, width: 4, height: 3 };
  const result = {
    type: 'tool/result',
    surfaceOp: 'append',
    seq: 4,
    time: 9,
    data: { message: { source: { callId: 'c1' }, content: [{ type: 'image', attachment }], isError: false }, meta: { ids: ['k1'], prompt: 'a star', model: 'm' } },
  };
  assert.deepEqual(definition.match(result), { id: 'c1', role: 'start' });
  // A result whose call this page never saw (an older Session) is known by its meta.
  assert.deepEqual(definition.match({ ...result, data: { ...result.data, message: { ...result.data.message, source: { callId: 'c9' } } } }), { id: 'c9', role: 'start' });

  const match = { event: result, location: { kind: 'step' } };
  const state = definition.start({}, match);
  const node = definition.buildViewNode({ key: 'images-result:c1', id: 'c1', state, start: match });
  assert.equal(node.kind, 'images-result');
  assert.equal(node.anchorSeq, 4.2);
  assert.equal(node.groupTree, 'turn');
  // A failed result draws no row.
  assert.equal(definition.buildViewNode({ key: 'k', id: 'c1', state: { ...state, isError: true }, start: match }), null);

  const row = seen.slots.find((s) => s.options.name === 'conversation.chat.node').component;
  hooks.reset();
  const tree = row({ node, sessionId: 's1' });
  const [img] = findAll(tree, (n) => n.type === 'img');
  assert.equal(img.props.src, '/__dsh_images/file/k1');
  assert.equal(img.props.alt, 'a star');
});

test('every picture shows its model and cost; the header sums what was spent', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const row = seen.slots.find((s) => s.options.name === 'conversation.chat.node').component;
  const attachment = { attachmentId: 'sha256:abc', mediaType: 'image/png', bytes: 10, width: 1024, height: 1536 };
  const node = { data: { callId: 'c1', content: [{ type: 'image', attachment }], isError: false, meta: { ids: ['k1'], prompt: 'p', model: 'gpt-image-1.5', cost: { amount: 0.1355, currency: 'USD', source: 'usage' } } } };
  hooks.reset();
  const text = collect(row({ node, sessionId: 's1' })).join(' ');
  assert.match(text, /gpt-image-1\.5 · 1024×1536 · ≈ \$0\.136/);

  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  globalThis.fetch = async (url) => {
    const path = String(url);
    if (path.startsWith('/__dsh_images/state')) return { ok: true, json: async () => ({ total: 2, totals: { USD: 0.27, CNY: 0.4 } }) };
    return {
      ok: true,
      json: async () => ({
        total: 2,
        hasMore: false,
        items: [
          { id: 'a', url: '/__dsh_images/file/a', width: 1, height: 1, prompt: 'x', model: 'gpt-image-1.5', cost: { amount: 0.07, currency: 'USD', source: 'list' }, createdAt: Date.now() },
          { id: 'b', url: '/__dsh_images/file/b', width: 1, height: 1, prompt: 'y', model: 'seedream', cost: { amount: 0.4, currency: 'CNY', source: 'manual' }, createdAt: Date.now() },
        ],
      }),
    };
  };
  hooks.reset();
  panel({});
  await flush();
  await flush();
  hooks.rewind();
  const tree = panel({});
  const all = collect(tree).join(' ');
  assert.match(all, /2 images · spent \$0\.27 · ¥0\.4/);
  assert.match(all, /gpt-image-1\.5 · 1×1 · ≈ \$0\.07/);
  assert.match(all, /seedream · 1×1 · ≈ ¥0\.4/);
  hooks.runCleanups();
});

test('the settings drawer shows what is in force, tests the connection, and saves without echoing the key', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const posts = [];
  const info = {
    values: { provider: '', baseURL: '', model: 'gpt-image-1', size: '1024x1024', quality: '', pricePerImage: 0, currency: 'USD' },
    defaults: { provider: '', baseURL: '', model: 'gpt-image-1', size: '1024x1024', quality: '' },
    effective: { provider: 'magpie', baseURL: 'http://127.0.0.1:3425/v1', model: 'gpt-image-1', keySource: 'provider', keyHint: '····test' },
    problem: '',
    storedKey: null,
    providers: [{ id: 'magpie', name: 'Magpie', baseURL: 'http://127.0.0.1:3425/v1', hasKey: true }],
    sessionProvider: 'magpie',
    priceListDate: '2026-11-09',
    stats: { total: 3, totals: { USD: 0.5 }, byModel: { 'gpt-image-1': { count: 3, totals: { USD: 0.5 } } } },
  };
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (init?.method === 'POST') {
      posts.push({ path, body: JSON.parse(init.body) });
      if (path === '/__dsh_images/models') return { ok: true, json: async () => ({ ok: true, baseURL: 'http://127.0.0.1:3425/v1', keySource: 'stored', models: [{ id: 'gpt-image-1.5', isImage: true }, { id: 'gpt-4o', isImage: false }] }) };
      return { ok: true, json: async () => ({ ok: true, ...info, stats: { ...info.stats, totals: { USD: 0.9 } } }) };
    }
    if (path.startsWith('/__dsh_images/settings?model=')) return { ok: true, json: async () => ({ model: 'gpt-image-1', source: 'list', family: 'gpt-image-1', perImage: { amount: 0.167, currency: 'USD' }, samples: [{ size: '1024x1024', price: { amount: 0.167, currency: 'USD' } }, { size: '1536x1024', price: { amount: 0.25, currency: 'USD' } }], priceListDate: '2026-11-09', gif: false }) };
    if (path === '/__dsh_images/settings') return { ok: true, json: async () => info };
    if (path.startsWith('/__dsh_images/state')) return { ok: true, json: async () => ({ total: 0, totals: {} }) };
    return { ok: true, json: async () => ({ items: [], hasMore: false, total: 0 }) };
  };
  hooks.reset();
  panel({});
  await flush();
  hooks.rewind();
  let tree = panel({});
  findAll(tree, (n) => n.props['data-dsh-images-settings-button'])[0].props.onClick();
  hooks.rewind();
  tree = panel({});
  await flush();
  await flush();
  hooks.rewind();
  tree = panel({});
  let drawer = findAll(tree, (n) => n.props['data-dsh-images-drawer'])[0];
  assert.ok(drawer, 'the drawer is open');
  // The price preview is asked a moment after the model settles.
  await new Promise((resolve) => setTimeout(resolve, 320));
  hooks.rewind();
  tree = panel({});
  drawer = findAll(tree, (n) => n.props['data-dsh-images-drawer'])[0];
  let text = collect(drawer).join(' ');
  assert.match(text, /Image generation/);
  assert.match(text, /3 images so far/);
  assert.match(text, /Built-in list for gpt-image-1: 1024×1024 \$0\.167 · 1536×1024 \$0\.25/);
  // The host says this model is not known to draw GIF frames.
  assert.match(collect(findAll(drawer, (n) => n.props['data-dsh-images-gif-hint'])[0]).join(''), /may not support GIF generation; gpt-image models are known to work/);
  const keyInput = findAll(drawer, (n) => n.props['data-dsh-images-field'] === 'apiKey')[0];
  assert.equal(keyInput.props.type, 'password');
  assert.match(keyInput.props.placeholder, /Using the provider's key ····test/);

  // Test the connection: the models come back and are offered as chips.
  findAll(drawer, (n) => n.props['data-dsh-images-probe'])[0].props.onClick();
  await flush();
  hooks.rewind();
  tree = panel({});
  drawer = findAll(tree, (n) => n.props['data-dsh-images-drawer'])[0];
  text = collect(drawer).join(' ');
  assert.match(text, /Connected: 2 models, 1 of them image models/);
  assert.equal(posts[0].path, '/__dsh_images/models');

  // Type a key and a model, save: the key goes in the POST once, nothing shows it back.
  findAll(drawer, (n) => n.props['data-dsh-images-field'] === 'apiKey')[0].props.onChange({ target: { value: 'sk-new-key-0000' } });
  findAll(drawer, (n) => n.props['data-dsh-images-field'] === 'model')[0].props.onChange({ target: { value: 'gpt-image-1.5' } });
  hooks.rewind();
  tree = panel({});
  drawer = findAll(tree, (n) => n.props['data-dsh-images-drawer'])[0];
  findAll(drawer, (n) => n.props['data-dsh-images-save'])[0].props.onClick();
  await flush();
  const saved = posts.find((p) => p.path === '/__dsh_images/settings');
  assert.equal(saved.body.apiKey, 'sk-new-key-0000');
  assert.equal(saved.body.model, 'gpt-image-1.5');
  hooks.rewind();
  tree = panel({});
  assert.equal(findAll(tree, (n) => n.props['data-dsh-images-drawer']).length, 0, 'the drawer closed');
  const after = collect(tree).join(' ');
  assert.match(after, /Settings saved/);
  assert.doesNotMatch(after, /sk-new-key/);
  hooks.runCleanups();
});

test('the composer shows the image model beside the conversation model\'s and switches it', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const seat = seen.slots.find((s) => s.options.name === 'conversation.input.right').component;
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const posts = [];
  let state = { enabled: true, model: 'oneapi/qwen-image-3.0-pro', defaultModel: 'gpt-image-1', used: ['oneapi/qwen-image-3.0-pro', 'sub2api/gpt-image-2.6'], total: 2, totals: {} };
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (init?.method === 'POST') {
      const body = JSON.parse(init.body);
      posts.push({ path, body });
      if (path === '/__dsh_images/models') return { ok: true, json: async () => ({ ok: true, models: [{ id: 'qwen-image-3.0-pro', isImage: true }, { id: 'sub2api/gpt-image-2.6', isImage: true }, { id: 'gpt-4o', isImage: false }] }) };
      if (path === '/__dsh_images/settings') {
        state = { ...state, model: body.model };
        return { ok: true, json: async () => ({ ok: true, values: { model: body.model } }) };
      }
    }
    if (path === '/__dsh_images/state') return { ok: true, json: async () => state };
    return { ok: true, json: async () => ({ items: [], hasMore: false, total: 0 }) };
  };
  let tree;
  const render = () => {
    hooks.rewind();
    tree = seat({});
    return tree;
  };
  const menu = () => findAll(tree, (n) => n.props['data-dsh-images-seat-menu'])[0];
  const options = () => findAll(menu(), (n) => n.props['data-dsh-images-seat-option'] !== undefined).map((n) => n.props['data-dsh-images-seat-option']);
  const trigger = () => findAll(tree, (n) => n.props['data-dsh-images-model-seat'] !== undefined)[0];

  // Nothing until the Host has said which model is in force.
  hooks.reset();
  assert.equal(seat({}), null);
  await flush();
  render();
  assert.equal(trigger().props['data-dsh-images-model-seat'], 'oneapi/qwen-image-3.0-pro');
  assert.match(collect(trigger()).join(''), /oneapi\/qwen-image-3\.0-pro/);
  assert.match(trigger().props.title, /Image model: oneapi\/qwen-image-3\.0-pro/);
  assert.equal(menu(), undefined);

  // Open: the models used here, then the provider's image models (not its chat ones), then settings.
  trigger().props.onClick();
  render();
  await flush();
  render();
  assert.deepEqual(options(), ['oneapi/qwen-image-3.0-pro', 'sub2api/gpt-image-2.6', 'gpt-image-1', 'qwen-image-3.0-pro']);
  assert.deepEqual(posts.map((p) => p.path), ['/__dsh_images/models']);
  const text = collect(menu()).join(' ');
  assert.match(text, /Used before/);
  assert.match(text, /From the provider/);
  assert.ok(findAll(menu(), (n) => n.props['data-dsh-images-seat-settings'])[0]);
  const current = findAll(menu(), (n) => n.props['data-dsh-images-seat-option'] === 'oneapi/qwen-image-3.0-pro')[0];
  assert.equal(current.props['aria-selected'], true);

  // Search loosely; an id nobody listed can be used as typed.
  findAll(menu(), (n) => n.props['data-dsh-images-seat-search'])[0].props.onChange({ target: { value: 'qwen' } });
  render();
  assert.deepEqual(options().slice(0, 2), ['oneapi/qwen-image-3.0-pro', 'qwen-image-3.0-pro']);
  assert.match(collect(menu()).join(' '), /Use “qwen”/);

  // Picking one switches it for every conversation and closes the menu.
  findAll(menu(), (n) => n.props['data-dsh-images-seat-option'] === 'qwen-image-3.0-pro')[0].props.onClick();
  await flush();
  render();
  assert.equal(menu(), undefined);
  assert.deepEqual(posts.at(-1), { path: '/__dsh_images/settings', body: { model: 'qwen-image-3.0-pro' } });
  assert.equal(trigger().props['data-dsh-images-model-seat'], 'qwen-image-3.0-pro');

  // The keyboard: type an id and press Enter. Words with spaces only search.
  trigger().props.onClick();
  render();
  findAll(menu(), (n) => n.props['data-dsh-images-seat-search'])[0].props.onChange({ target: { value: 'no such thing' } });
  render();
  assert.deepEqual(options(), []);
  menu().props.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} });
  render();
  assert.ok(menu(), 'still open');
  assert.equal(posts.filter((p) => p.path === '/__dsh_images/settings').length, 1);
  assert.deepEqual(seen.selected, []);
  findAll(menu(), (n) => n.props['data-dsh-images-seat-search'])[0].props.onChange({ target: { value: 'my-own-model' } });
  render();
  assert.deepEqual(options(), ['my-own-model']);
  const keys = { preventDefault() {}, stopPropagation() {} };
  menu().props.onKeyDown({ key: 'Enter', ...keys });
  await flush();
  render();
  assert.deepEqual(posts.at(-1).body, { model: 'my-own-model' });
  assert.equal(trigger().props['data-dsh-images-model-seat'], 'my-own-model');

  // Escape closes without switching.
  trigger().props.onClick();
  render();
  menu().props.onKeyDown({ key: 'ArrowDown', ...keys });
  menu().props.onKeyDown({ key: 'Escape', ...keys });
  render();
  assert.equal(menu(), undefined);
  assert.equal(posts.filter((p) => p.path === '/__dsh_images/settings').length, 2);

  // The settings row opens the panel with its drawer.
  trigger().props.onClick();
  render();
  findAll(menu(), (n) => n.props['data-dsh-images-seat-settings'])[0].props.onClick();
  render();
  assert.equal(menu(), undefined);
  assert.deepEqual(seen.selected, ['images']);
  hooks.reset();
  globalThis.fetch = async (url) => ({ ok: true, json: async () => (String(url) === '/__dsh_images/settings' ? null : { items: [], hasMore: false, total: 0 }) });
  const opened = panel({});
  assert.equal(findAll(opened, (n) => n.props['data-dsh-images-drawer']).length, 1, 'the drawer opened with the panel');
  hooks.runCleanups();
});

test('the composer hides the image model while generate_image is off, and a refused switch goes back', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const seat = seen.slots.find((s) => s.options.name === 'conversation.input.right').component;
  let state = { enabled: false, model: 'gpt-image-1', defaultModel: '', used: [] };
  globalThis.fetch = async (url, init) => {
    if (init?.method === 'POST') return String(url) === '/__dsh_images/models' ? { ok: false, json: async () => null } : { ok: false, json: async () => null };
    return { ok: true, json: async () => state };
  };
  hooks.reset();
  seat({});
  await flush();
  hooks.rewind();
  assert.equal(seat({}), null, 'off: no seat');

  // On again, with no model yet: the seat asks for one.
  state = { enabled: true, model: '', defaultModel: '', used: [] };
  hooks.reset();
  seat({});
  await flush();
  hooks.rewind();
  let tree = seat({});
  let trigger = findAll(tree, (n) => n.props['data-dsh-images-model-seat'] !== undefined)[0];
  assert.match(collect(trigger).join(''), /Image model/);
  assert.match(trigger.props.title, /No image model yet/);

  // The provider listing failed, and the Host refused the switch: the model stays as it was.
  trigger.props.onClick();
  hooks.rewind();
  tree = seat({});
  await flush();
  hooks.rewind();
  tree = seat({});
  const menu = findAll(tree, (n) => n.props['data-dsh-images-seat-menu'])[0];
  assert.ok(findAll(menu, (n) => n.props['data-dsh-images-seat-list-failed'])[0]);
  findAll(menu, (n) => n.props['data-dsh-images-seat-search'])[0].props.onChange({ target: { value: 'gpt-image-2' } });
  hooks.rewind();
  tree = seat({});
  findAll(tree, (n) => n.props['data-dsh-images-seat-menu'])[0].props.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} });
  await flush();
  await flush();
  hooks.rewind();
  tree = seat({});
  trigger = findAll(tree, (n) => n.props['data-dsh-images-model-seat'] !== undefined)[0];
  assert.equal(trigger.props['data-dsh-images-model-seat'], '');
  assert.match(trigger.props.title, /Could not switch the image model/);
  hooks.runCleanups();
});

test('the model picker filters loosely, carries the gateway prefix to catalog models, and picks with the keyboard', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const info = {
    values: { provider: '', baseURL: '', model: 'sub2api/gpt-image-1.5', size: '1024x1024', quality: '', pricePerImage: 0, currency: 'USD' },
    defaults: { provider: '', baseURL: '', model: '', size: '1024x1024', quality: '' },
    effective: { provider: 'magpie', baseURL: 'http://127.0.0.1:3425/v1', model: 'sub2api/gpt-image-1.5', keySource: 'provider', keyHint: '····test' },
    problem: '',
    storedKey: null,
    providers: [],
    sessionProvider: 'magpie',
    priceListDate: '2026-11-09',
    catalog: { name: 'LiteLLM', enabled: true, count: 3, fetchedAt: Date.UTC(2026, 10, 9), loading: false, error: '' },
    stats: { total: 1, totals: {}, byModel: { 'sub2api/gpt-image-1.5': { count: 1, totals: {} } } },
  };
  const catalog = { status: info.catalog, names: ['gpt-image-1.5', 'gpt-image-2', 'gpt-image-2.6-sunburst', 'grok-imagine-image'] };
  globalThis.fetch = async (url, init) => {
    const path = String(url);
    if (init?.method === 'POST' && path === '/__dsh_images/models') return { ok: true, json: async () => ({ ok: true, models: [{ id: 'sub2api/gpt-5.4', isImage: false }, { id: 'sub2api/gpt-6', isImage: false }] }) };
    if (path === '/__dsh_images/catalog') return { ok: true, json: async () => catalog };
    if (path.startsWith('/__dsh_images/settings?model=')) {
      return { ok: true, json: async () => ({ model: 'x', source: 'catalog', family: '', catalog: { name: 'gpt-image-2.6-sunburst', provider: 'openai', approximate: false, tokens: { textIn: 5, imageOut: 30 }, fetchedAt: 0 } }) };
    }
    if (path === '/__dsh_images/settings') return { ok: true, json: async () => info };
    if (path.startsWith('/__dsh_images/state')) return { ok: true, json: async () => ({ total: 0, totals: {} }) };
    return { ok: true, json: async () => ({ items: [], hasMore: false, total: 0 }) };
  };
  const render = () => {
    hooks.rewind();
    return findAll(panel({}), (n) => n.props['data-dsh-images-drawer'])[0];
  };
  const input = (drawer) => findAll(drawer, (n) => n.props['data-dsh-images-field'] === 'model')[0];
  const options = (drawer) => findAll(drawer, (n) => n.props['data-dsh-images-model-option']).map((n) => n.props['data-dsh-images-model-option']);
  const key = (drawer, k) => {
    const e = { key: k, preventDefault() {}, stopPropagation() {} };
    input(drawer).props.onKeyDown(e);
  };

  hooks.reset();
  panel({});
  await flush();
  hooks.rewind();
  findAll(panel({}), (n) => n.props['data-dsh-images-settings-button'])[0].props.onClick();
  render();
  await flush();
  await flush();
  let drawer = render();
  assert.equal(input(drawer).props.role, 'combobox');
  assert.equal(input(drawer).props['aria-expanded'], false);
  assert.match(collect(drawer).join(' '), /LiteLLM price list: 3 image models, as of 2026-11-09/);

  // Opening shows everything, even with a value in the field; catalog names take the field's prefix.
  input(drawer).props.onFocus();
  drawer = render();
  assert.equal(input(drawer).props['aria-expanded'], true);
  assert.deepEqual(options(drawer), ['sub2api/gpt-image-1.5', 'sub2api/gpt-image-2', 'sub2api/gpt-image-2.6-sunburst', 'sub2api/grok-imagine-image']);
  assert.match(collect(drawer).join(' '), /In the LiteLLM price list · sub2api\//);

  // Test the connection: the provider's models join the list.
  findAll(drawer, (n) => n.props['data-dsh-images-probe'])[0].props.onClick();
  await flush();
  drawer = render();
  assert.equal(options(drawer).length, 6);

  // Loose typing: letters may be skipped, terms may be split.
  input(drawer).props.onChange({ target: { value: 'img26' } });
  drawer = render();
  assert.deepEqual(options(drawer), ['sub2api/gpt-image-2.6-sunburst']);
  input(drawer).props.onChange({ target: { value: '2 sun' } });
  drawer = render();
  assert.deepEqual(options(drawer), ['sub2api/gpt-image-2.6-sunburst']);
  input(drawer).props.onChange({ target: { value: 'gpt' } });
  drawer = render();
  assert.equal(options(drawer)[0], 'sub2api/gpt-image-1.5', 'what was used before comes first');
  assert.ok(options(drawer).includes('sub2api/gpt-6'));
  input(drawer).props.onChange({ target: { value: 'zzz' } });
  drawer = render();
  assert.deepEqual(options(drawer), []);
  assert.match(collect(drawer).join(' '), /Nothing matches; the id as typed is used/);

  // A typed prefix replaces the field's for catalog names.
  input(drawer).props.onChange({ target: { value: 'openai/grok' } });
  drawer = render();
  assert.deepEqual(options(drawer), ['openai/grok-imagine-image']);

  // Arrow keys and Enter pick; Escape closes the list.
  input(drawer).props.onChange({ target: { value: 'gpt image 2' } });
  drawer = render();
  assert.deepEqual(options(drawer).slice(0, 3), ['sub2api/gpt-image-1.5', 'sub2api/gpt-image-2', 'sub2api/gpt-image-2.6-sunburst']);
  key(drawer, 'ArrowDown');
  drawer = render();
  key(drawer, 'ArrowDown');
  drawer = render();
  key(drawer, 'Enter');
  drawer = render();
  assert.equal(input(drawer).props.value, 'sub2api/gpt-image-2.6-sunburst');
  assert.equal(input(drawer).props['aria-expanded'], false);
  input(drawer).props.onFocus();
  drawer = render();
  assert.equal(input(drawer).props['aria-expanded'], true);
  key(drawer, 'Escape');
  drawer = render();
  assert.equal(input(drawer).props['aria-expanded'], false);

  // How the picked model is billed.
  await new Promise((resolve) => setTimeout(resolve, 320));
  drawer = render();
  assert.match(collect(drawer).join(' '), /The LiteLLM price list has gpt-image-2\.6-sunburst: text in \$5, image out \$30 per million tokens/);
  hooks.runCleanups();
});

test('the Recipes tab lists recipes, filters them, and a recipe starts a conversation with its blanks filled, in the Images workspace', async () => {
  const { exports, hooks } = await loadClient();
  const drafts = [];
  const registered = [];
  const { ctx, seen } = fakeContext({
    services: {
      uiWorkspace: { startSession: (workspaceId, options) => drafts.push({ workspaceId, options }) },
      workspaces: {
        create: async ({ path }) => {
          registered.push(path);
          return { workspaceId: 'ws-images', path, displayTitle: 'Images' };
        },
        list: { getSnapshot: () => ({ phase: 'ready', items: [{ workspaceId: 'ws-dsh', path: '/src/dsh' }] }) },
      },
    },
  });
  exports.apply(ctx);
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const stored = new Map([['dsh-images:tab', 'recipes']]);
  globalThis.localStorage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v) };
  const recipes = [
    {
      ref: 'builtin:desk-figurine',
      origin: 'builtin',
      id: 'desk-figurine',
      title: { zh: '桌面手办', en: 'Desk figurine' },
      summary: { en: 'A photo as a figurine' },
      category: 'photo',
      tags: ['figurine'],
      inputs: [{ name: 'photo', label: { en: 'A photo of a pet' } }],
      slots: [{ name: 'scene', label: { en: 'Scene' }, default: 'a tidy desk' }],
      prompt: 'Turn the pet into a figurine on {{scene}}',
      params: { size: '1024x1536' },
      source: { repo: 'someone/prompts', url: 'https://github.com/someone/prompts', license: 'MIT', author: '@someone' },
      coverUrl: '/__dsh_images/recipe-cover/builtin%3Adesk-figurine?v=1',
      uses: 2,
    },
    { ref: 'mine:neon', origin: 'mine', id: 'neon', title: { en: 'Neon sign' }, summary: {}, category: 'illustration', tags: [], inputs: [], slots: [], prompt: 'neon', params: {}, createdAt: 5, uses: 0, coverUrl: '/__dsh_images/recipe-cover/mine%3Aneon?v=1' },
    { ref: 'community:riso', origin: 'community', id: 'riso', title: { en: 'Riso poster' }, summary: {}, category: 'editorial', tags: [], inputs: [], slots: [], prompt: 'riso', params: { size: '1024x1536' }, author: 'github:ana', issue: 3, repo: 'kadaliao/dsh-images-recipes', stats: { votes: 4, works: 1 }, uses: 0 },
  ];
  const posts = [];
  globalThis.fetch = async (url, init) => {
    if (init?.method === 'POST') {
      const body = JSON.parse(init.body);
      posts.push({ url: String(url), body });
      if (String(url) === '/__dsh_images/workspace') return { ok: true, json: async () => ({ ok: true, path: '/home/u/.dsh/images/workspace', workspaceId: 'ws-images' }) };
      if (body.action === 'submit') {
        return {
          ok: true,
          json: async () => ({
            ok: true,
            url: 'https://ghe.example.com/team/recipes/issues/new?body=x',
            targets: [
              { key: 's1', title: { zh: '组里的玩法', en: 'Team recipes' }, home: 'https://ghe.example.com/team/recipes', issues: 'open', default: false, url: 'https://ghe.example.com/team/recipes/issues/new?body=x' },
              { key: 'community', title: null, home: 'https://github.com/kadaliao/dsh-images-recipes', issues: 'reviewed', default: true, url: 'https://github.com/kadaliao/dsh-images-recipes/issues/new?template=recipe.yml' },
            ],
            recipe: { title: { en: 'Neon sign' }, summary: {}, category: 'illustration', prompt: 'neon', params: {} },
          }),
        };
      }
      return { ok: true, json: async () => (body.action === 'export' ? { ok: true, code: 'dshimg1.abc', text: 'share text dshimg1.abc' } : { ok: true }) };
    }
    if (String(url).startsWith('/__dsh_images/recipe-cover/')) return { ok: true, blob: async () => ({ type: 'image/png', from: String(url) }) };
    if (String(url).startsWith('/__dsh_images/recipes')) {
      return { ok: true, json: async () => ({ ok: true, sources: [{ key: 'builtin', kind: 'builtin', count: 1 }, { key: 'mine', kind: 'mine', count: 1 }, { key: 'community', kind: 'remote', default: true, count: 1 }], recipes }) };
    }
    return { ok: true, json: async () => ({ items: [], hasMore: false, total: 0 }) };
  };
  try {
    hooks.reset();
    let tree = panel({});
    await flush();
    await flush();
    hooks.rewind();
    tree = panel({});
    const tab = findAll(tree, (n) => n.props['data-dsh-images-tab'] === 'recipes')[0];
    assert.equal(tab.props['aria-selected'], true);
    let cards = findAll(tree, (n) => n.props['data-dsh-images-recipe']);
    // The user's own first, then the built-in ones, then the community's.
    assert.deepEqual(cards.map((c) => c.props['data-dsh-images-recipe']), ['mine:neon', 'builtin:desk-figurine', 'community:riso']);
    const text = collect(tree).join(' ');
    assert.match(text, /3 recipes/);
    assert.match(text, /Photo/);
    assert.match(text, /used 2×/);
    assert.match(text, /4 👍/);

    // Only the community's.
    findAll(tree, (n) => n.props['data-dsh-images-origin'] === 'remote')[0].props.onClick();
    hooks.rewind();
    tree = panel({});
    cards = findAll(tree, (n) => n.props['data-dsh-images-recipe']);
    assert.deepEqual(cards.map((c) => c.props['data-dsh-images-recipe']), ['community:riso']);
    findAll(tree, (n) => n.props['data-dsh-images-origin'] === 'all')[0].props.onClick();
    hooks.rewind();
    tree = panel({});

    // Open the figurine, fill its blank and start.
    findAll(tree, (n) => n.props['data-dsh-images-recipe'] === 'builtin:desk-figurine')[0].props.onClick();
    hooks.rewind();
    tree = panel({});
    const sheetText = collect(tree).join(' ');
    assert.match(sheetText, /Works on 1 picture\(s\) of yours/);
    assert.match(sheetText, /From +someone\/prompts +· @someone +· MIT/);
    findAll(tree, (n) => n.props['data-dsh-images-slot'] === 'scene')[0].props.onChange({ target: { value: 'a bookshelf' } });
    hooks.rewind();
    tree = panel({});
    findAll(tree, (n) => n.props['data-dsh-images-extra'])[0].props.onChange({ target: { value: 'glossy paint' } });
    hooks.rewind();
    tree = panel({});
    findAll(tree, (n) => n.props['data-dsh-images-start'])[0].props.onClick();
    await flush();
    await flush();
    await flush();
    assert.equal(drafts.length, 1);
    // Its own workspace, named after the panel; never the one the person was last in.
    assert.deepEqual(posts.find((p) => p.url === '/__dsh_images/workspace'), { url: '/__dsh_images/workspace', body: { title: 'Images' } });
    assert.deepEqual(registered, ['/home/u/.dsh/images/workspace']);
    assert.equal(drafts[0].workspaceId, 'ws-images');
    assert.equal(drafts[0].options.whenDraftExists, 'replace');
    assert.equal(drafts[0].options.prompt, 'Draw a picture with the "Desk figurine" recipe (recipe: builtin:desk-figurine).\nScene: a bookshelf\nAlso: glossy paint\nAttached: A photo of a pet.');
    hooks.rewind();
    tree = panel({});
    assert.match(collect(tree).join(' '), /attach the picture\(s\) in the composer/);
    assert.equal(findAll(tree, (n) => n.props['data-dsh-images-start']).length, 0, 'the sheet closed');

    // The community recipe: its works wall, and a recipe code to copy.
    findAll(tree, (n) => n.props['data-dsh-images-recipe'] === 'community:riso')[0].props.onClick();
    hooks.rewind();
    tree = panel({});
    assert.match(collect(tree).join(' '), /Works wall \(1\)/);
    assert.equal(findAll(tree, (n) => n.props['data-dsh-images-share']).length, 0, 'only your own recipes are shared to the community');
    findAll(tree, (n) => n.props['data-dsh-images-copy-code'])[0].props.onClick();
    await flush();
    await flush();
    assert.deepEqual(posts.at(-1), { url: '/__dsh_images/recipes', body: { action: 'export', ref: 'community:riso', lang: 'en' } });
    // Close it by its backdrop.
    findAll(tree, (n) => n.props['data-dsh-images-drawer'])[0].children[1].props.onClick();
    hooks.rewind();
    tree = panel({});
    assert.equal(findAll(tree, (n) => n.props['data-dsh-images-drawer']).length, 0);

    // One of the user's own: shared to a team repository, where it is live once submitted, or to the reviewed community.
    findAll(tree, (n) => n.props['data-dsh-images-recipe'] === 'mine:neon')[0].props.onClick();
    hooks.rewind();
    tree = panel({});
    findAll(tree, (n) => n.props['data-dsh-images-share'])[0].props.onClick();
    await flush();
    await flush();
    hooks.rewind();
    tree = panel({});
    const targets = findAll(tree, (n) => n.props['data-dsh-images-share-target'] !== undefined);
    assert.deepEqual(targets.map((n) => n.props['data-dsh-images-share-target']), ['s1', 'community']);
    let shareText = collect(tree).join(' ');
    assert.match(shareText, /Team recipes +live once submitted/);
    assert.match(shareText, /DSH Images community +reviewed first/);
    assert.match(shareText, /opens a new issue in Team recipes/);
    assert.match(shareText, /Open GitHub copies the cover to the clipboard/);
    const opened = [];
    const clipboard = [];
    globalThis.window.open = (url) => opened.push({ url, clipboard: clipboard.length });
    globalThis.ClipboardItem = class {
      constructor(items) {
        this.items = items;
      }
    };
    Object.defineProperty(globalThis.navigator, 'clipboard', { configurable: true, value: { write: async (items) => clipboard.push(await items[0].items['image/png']) } });
    findAll(targets[1], (n) => n.type === 'input')[0].props.onChange();
    hooks.rewind();
    tree = panel({});
    shareText = collect(tree).join(' ');
    assert.match(shareText, /Once it is reviewed/);
    findAll(tree, (n) => n.props['data-dsh-images-open-github'])[0].props.onClick();
    await flush();
    await flush();
    // The cover was on the clipboard before the page opened.
    assert.deepEqual(clipboard, [{ type: 'image/png', from: '/__dsh_images/recipe-cover/mine%3Aneon?v=1' }]);
    assert.deepEqual(opened, [{ url: 'https://github.com/kadaliao/dsh-images-recipes/issues/new?template=recipe.yml', clipboard: 1 }]);
    hooks.rewind();
    tree = panel({});
    assert.match(collect(tree).join(' '), /the cover is on the clipboard: paste it under Cover/);

    // A recipe with no blanks says so before it is shared, and the model can give it some first.
    assert.match(shareText, /This recipe has no blanks to fill in, so others can only draw this same picture again/);
    findAll(tree, (n) => n.props['data-dsh-images-share'])[0].props.onClick();
    await flush();
    await flush();
    hooks.rewind();
    tree = panel({});
    findAll(tree, (n) => n.props['data-dsh-images-make-template'])[0].props.onClick();
    for (let i = 0; i < 4; i += 1) await flush();
    assert.equal(drafts.length, 2);
    assert.match(drafts[1].options.prompt, /^Give my recipe "Neon sign" blanks to fill in \(recipe: mine:neon\): .*blanks like \{\{name\}\}.*image_recipes update\.$/);
    hooks.rewind();
    tree = panel({});
    assert.match(collect(tree).join(' '), /press Send and the model picks the blanks/);
    assert.equal(findAll(tree, (n) => n.props['data-dsh-images-drawer']).length, 0, 'the sheet closed');
  } finally {
    delete globalThis.localStorage;
    delete globalThis.window.open;
    delete globalThis.ClipboardItem;
    delete globalThis.navigator.clipboard;
  }
});

test('a recipe shared without its cover says so on its card, and one click copies the cover and opens its issue', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const stored = new Map([['dsh-images:tab', 'recipes']]);
  globalThis.localStorage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v) };
  const base = { summary: {}, category: 'illustration', tags: [], inputs: [], slots: [], prompt: 'p', params: {}, uses: 0, author: 'github:me' };
  const recipes = [
    { ...base, ref: 's1:neon-5', origin: 's1', id: 'neon-5', title: { en: 'Neon sign' }, issue: 5, issueUrl: 'https://ghe.example.com/team/recipes/issues/5', fillCoverUrl: '/__dsh_images/recipe-cover/mine%3Aneon?v=9' },
    { ...base, ref: 's1:ink-6', origin: 's1', id: 'ink-6', title: { en: 'Ink' }, issue: 6, issueUrl: 'https://ghe.example.com/team/recipes/issues/6' },
  ];
  globalThis.fetch = async (url) => {
    if (String(url).startsWith('/__dsh_images/recipe-cover/')) return { ok: true, blob: async () => ({ type: 'image/png', from: String(url) }) };
    if (String(url).startsWith('/__dsh_images/recipes')) return { ok: true, json: async () => ({ ok: true, sources: [{ key: 's1', kind: 'remote', count: 2 }], recipes }) };
    return { ok: true, json: async () => ({ items: [], hasMore: false, total: 0 }) };
  };
  const opened = [];
  const clipboard = [];
  const saved = [];
  globalThis.window.open = (url) => opened.push({ url, clipboard: clipboard.length, saved: saved.length });
  globalThis.ClipboardItem = class {
    constructor(items) {
      this.items = items;
    }
  };
  let refuse = false;
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    configurable: true,
    value: {
      write: async (items) => {
        if (refuse) throw new Error('denied');
        clipboard.push(await items[0].items['image/png']);
      },
    },
  });
  globalThis.document = { body: { style: {}, appendChild() {} }, addEventListener() {}, removeEventListener() {}, createElement: () => ({ click() { saved.push({ href: this.href, download: this.download }); }, remove() {} }) };
  try {
    hooks.reset();
    panel({});
    await flush();
    await flush();
    hooks.rewind();
    let tree = panel({});
    const buttons = findAll(tree, (n) => n.props['data-dsh-images-fill-cover']);
    assert.deepEqual(buttons.map((b) => b.props['data-dsh-images-fill-cover']), ['s1:neon-5']);
    assert.match(collect(buttons[0]).join(''), /No cover · Add it/);
    assert.match(buttons[0].props.title, /You shared this recipe and its issue has no cover/);
    let stopped = false;
    buttons[0].props.onClick({ stopPropagation: () => (stopped = true) });
    await flush();
    await flush();
    assert.equal(stopped, true, 'the card does not open as well');
    // The cover is on the clipboard before the issue opens.
    assert.deepEqual(clipboard, [{ type: 'image/png', from: '/__dsh_images/recipe-cover/mine%3Aneon?v=9' }]);
    assert.deepEqual(opened, [{ url: 'https://ghe.example.com/team/recipes/issues/5', clipboard: 1, saved: 0 }]);
    hooks.rewind();
    tree = panel({});
    assert.match(collect(tree).join(' '), /Opened the issue, and the cover is on the clipboard: ··· → Edit, paste it under Cover/);
    assert.equal(findAll(tree, (n) => n.props['data-dsh-images-drawer']).length, 0);

    // Its sheet says so too; when the clipboard says no, the cover is downloaded to drag in.
    findAll(tree, (n) => n.props['data-dsh-images-recipe'] === 's1:neon-5')[0].props.onClick();
    hooks.rewind();
    tree = panel({});
    const drawer = findAll(tree, (n) => n.props['data-dsh-images-drawer'])[0];
    assert.match(collect(findAll(drawer, (n) => n.props['data-dsh-images-fill-note'])[0]).join(' '), /You shared this recipe and its issue has no cover/);
    refuse = true;
    findAll(drawer, (n) => n.props['data-dsh-images-fill-cover'])[0].props.onClick();
    await flush();
    await flush();
    assert.deepEqual(saved, [{ href: '/__dsh_images/recipe-cover/mine%3Aneon?v=9', download: 'neon-5-cover' }]);
    assert.deepEqual(opened.at(-1), { url: 'https://ghe.example.com/team/recipes/issues/5', clipboard: 1, saved: 1 });
    hooks.rewind();
    tree = panel({});
    assert.match(collect(tree).join(' '), /Opened the issue and downloaded the cover: ··· → Edit, drag it under Cover/);
  } finally {
    // The open sheet lets go of the document before it goes.
    hooks.runCleanups();
    delete globalThis.localStorage;
    delete globalThis.window.open;
    delete globalThis.ClipboardItem;
    delete globalThis.navigator.clipboard;
    delete globalThis.document;
  }
});

test('a recipe card takes its cover\'s own shape, not the recipe size\'s, and the open recipe shows the cover whole', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const stored = new Map([['dsh-images:tab', 'recipes']]);
  globalThis.localStorage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v) };
  const base = { summary: {}, category: 'illustration', tags: [], inputs: [], slots: [], prompt: 'p', uses: 0 };
  const recipes = [
    { ...base, ref: 'builtin:wide', origin: 'builtin', id: 'wide', title: { en: 'Wide' }, params: { size: '1024x1536' }, coverUrl: '/c/wide', coverWidth: 1536, coverHeight: 1024 },
    { ...base, ref: 'builtin:strip', origin: 'builtin', id: 'strip', title: { en: 'Strip' }, params: { size: '1536x1024' }, coverUrl: '/c/strip', coverWidth: 3000, coverHeight: 600 },
    { ...base, ref: 'community:late', origin: 'community', id: 'late', title: { en: 'Late' }, params: { size: '1024x1536' }, coverUrl: '/c/late', stats: {} },
    { ...base, ref: 'mine:bare', origin: 'mine', id: 'bare', title: { en: 'Bare' }, params: { size: '1536x1024' }, createdAt: 1 },
  ];
  globalThis.fetch = async (url) => {
    if (String(url).startsWith('/__dsh_images/recipes')) return { ok: true, json: async () => ({ ok: true, sources: [{ key: 'builtin', kind: 'builtin', count: 2 }], recipes }) };
    return { ok: true, json: async () => ({ items: [], hasMore: false, total: 0 }) };
  };
  try {
    hooks.reset();
    panel({});
    await flush();
    await flush();
    const shapes = () => {
      hooks.rewind();
      const tree = panel({});
      const out = {};
      for (const card of findAll(tree, (n) => n.props['data-dsh-images-recipe'])) out[card.props['data-dsh-images-recipe']] = findAll(card, (n) => n.props.style?.aspectRatio)[0].props.style.aspectRatio;
      return { tree, out };
    };
    let { tree, out } = shapes();
    // The cover's own shape; a 5:1 strip is held at 3:1; without a cover, the size's shape.
    assert.deepEqual(out, { 'mine:bare': '1.5', 'builtin:wide': '1.5', 'builtin:strip': '3', 'community:late': '0.6667' });
    // A cover the listing could not measure takes its shape once it has loaded.
    const late = findAll(tree, (n) => n.props['data-dsh-images-recipe'] === 'community:late')[0];
    findAll(late, (n) => n.type === 'img')[0].props.onLoad({ currentTarget: { naturalWidth: 1200, naturalHeight: 1200 } });
    ({ tree, out } = shapes());
    assert.equal(out['community:late'], '1');
    assert.equal(findAll(findAll(tree, (n) => n.props['data-dsh-images-recipe'] === 'builtin:wide')[0], (n) => n.type === 'img')[0].props.onLoad, undefined, 'a measured cover needs no second look');

    // Opened: a box of the cover's shape, at most 340 high, with all of the picture in it.
    findAll(tree, (n) => n.props['data-dsh-images-recipe'] === 'builtin:wide')[0].props.onClick();
    hooks.rewind();
    tree = panel({});
    const cover = findAll(tree, (n) => n.props['data-dsh-images-recipe-cover'])[0];
    assert.equal(cover.props.style.aspectRatio, '1.5');
    assert.equal(cover.props.style.width, 'min(100%, 510px)');
    assert.equal(findAll(cover, (n) => n.type === 'img')[0].props.style.objectFit, 'contain');
  } finally {
    delete globalThis.localStorage;
  }
});

test('several community sources are each a filter, and changing the source keeps the chosen kind and its chip', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const stored = new Map([['dsh-images:tab', 'recipes']]);
  globalThis.localStorage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v) };
  const base = { summary: {}, tags: [], inputs: [], slots: [], params: {}, uses: 0, stats: {} };
  const recipes = [
    { ...base, ref: 'builtin:fig', origin: 'builtin', id: 'fig', title: { en: 'Fig' }, category: 'photo', prompt: 'p' },
    { ...base, ref: 'mine:neon', origin: 'mine', id: 'neon', title: { en: 'Neon' }, category: 'illustration', prompt: 'p', createdAt: 1 },
    { ...base, ref: 'community:riso', origin: 'community', id: 'riso', title: { en: 'Riso' }, category: 'editorial' },
    { ...base, ref: 's1:team-photo', origin: 's1', id: 'team-photo', title: { en: 'Team photo' }, category: 'photo' },
    { ...base, ref: 's1:team-poster', origin: 's1', id: 'team-poster', title: { en: 'Team poster' }, category: 'editorial' },
  ];
  const sources = [
    { key: 'builtin', kind: 'builtin', count: 1 },
    { key: 'mine', kind: 'mine', count: 1 },
    { key: 'community', kind: 'remote', default: true, count: 1 },
    { key: 's1', kind: 'remote', url: 'https://ghe.example.com/team/recipes', title: { zh: '组里的玩法', en: 'Team recipes' }, count: 2 },
  ];
  globalThis.fetch = async (url) => {
    if (String(url).startsWith('/__dsh_images/recipes')) return { ok: true, json: async () => ({ ok: true, sources, recipes }) };
    return { ok: true, json: async () => ({ items: [], hasMore: false, total: 0 }) };
  };
  try {
    hooks.reset();
    panel({});
    await flush();
    await flush();
    const render = () => {
      hooks.rewind();
      return panel({});
    };
    const marked = (tree, attr) => findAll(tree, (n) => n.props[attr] !== undefined).map((n) => n.props[attr]);
    const click = (tree, attr, value) => findAll(tree, (n) => n.props[attr] === value)[0].props.onClick();

    let tree = render();
    // "Community" is all of them; each source is also there by its name.
    assert.deepEqual(marked(tree, 'data-dsh-images-origin'), ['all', 'builtin', 'mine', 'remote', 'community', 's1']);
    assert.match(collect(tree).join(' '), /DSH Images community/);
    assert.match(collect(tree).join(' '), /Team recipes/);
    click(tree, 'data-dsh-images-origin', 'remote');
    assert.deepEqual(marked(render(), 'data-dsh-images-recipe').sort(), ['community:riso', 's1:team-photo', 's1:team-poster']);

    // One source: its recipes, and the kinds it has.
    click(render(), 'data-dsh-images-origin', 's1');
    tree = render();
    assert.deepEqual(marked(tree, 'data-dsh-images-recipe').sort(), ['s1:team-photo', 's1:team-poster']);
    assert.deepEqual(marked(tree, 'data-dsh-images-category').sort(), ['editorial', 'photo']);

    // A kind narrows that source; the source stays chosen.
    click(tree, 'data-dsh-images-category', 'editorial');
    assert.deepEqual(marked(render(), 'data-dsh-images-recipe'), ['s1:team-poster']);

    // Another source without that kind: nothing matches, and the kind's chip is still there to clear it.
    click(render(), 'data-dsh-images-origin', 'mine');
    tree = render();
    assert.deepEqual(marked(tree, 'data-dsh-images-recipe'), []);
    assert.deepEqual(marked(tree, 'data-dsh-images-category').sort(), ['editorial', 'illustration']);
    click(tree, 'data-dsh-images-category', 'editorial');
    tree = render();
    assert.deepEqual(marked(tree, 'data-dsh-images-recipe'), ['mine:neon']);
    // With one kind and none chosen there is nothing to choose between.
    assert.deepEqual(marked(tree, 'data-dsh-images-category'), []);
  } finally {
    delete globalThis.localStorage;
  }
});

test('a category of a source\'s own gets a chip, a name and a tint, and stays a choice when the recipe is edited', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const stored = new Map([['dsh-images:tab', 'recipes']]);
  globalThis.localStorage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v) };
  const base = { summary: {}, tags: [], inputs: [], slots: [], params: {}, uses: 0, stats: {} };
  const recipes = [
    { ...base, ref: 'builtin:fig', origin: 'builtin', id: 'fig', title: { en: 'Fig' }, category: 'photo', prompt: 'p' },
    { ...base, ref: 'mine:head', origin: 'mine', id: 'head', title: { en: 'Head' }, category: 'portrait', prompt: 'p', createdAt: 1 },
    { ...base, ref: 'community:oil', origin: 'community', id: 'oil', title: { en: 'Oil' }, category: 'fine-art' },
    { ...base, ref: 'community:comic', origin: 'community', id: 'comic', title: { en: 'Strip' }, category: 'comic' },
  ];
  globalThis.fetch = async (url) => {
    if (String(url).startsWith('/__dsh_images/recipes')) return { ok: true, json: async () => ({ ok: true, sources: [{ key: 'builtin', kind: 'builtin', count: 1 }, { key: 'mine', kind: 'mine', count: 1 }, { key: 'community', kind: 'remote', default: true, count: 2 }], recipes }) };
    return { ok: true, json: async () => ({ items: [], hasMore: false, total: 0 }) };
  };
  try {
    hooks.reset();
    panel({});
    await flush();
    await flush();
    const render = () => {
      hooks.rewind();
      return panel({});
    };
    const marked = (tree, attr) => findAll(tree, (n) => n.props[attr] !== undefined).map((n) => n.props[attr]);

    let tree = render();
    // The built-in ones in their order, then the source's own by name, each named from its slug.
    assert.deepEqual(marked(tree, 'data-dsh-images-category'), ['photo', 'comic', 'fine-art', 'portrait']);
    const chip = (key) => collect(findAll(tree, (n) => n.props['data-dsh-images-category'] === key)[0]).join('');
    assert.deepEqual([chip('photo'), chip('fine-art'), chip('portrait')], ['Photo', 'Fine art', 'Portrait']);
    findAll(tree, (n) => n.props['data-dsh-images-category'] === 'fine-art')[0].props.onClick();
    tree = render();
    assert.deepEqual(marked(tree, 'data-dsh-images-recipe'), ['community:oil']);
    // Its placeholder cover is one of the nine tints, and the same one every time.
    const gradient = () => findAll(findAll(render(), (n) => n.props['data-dsh-images-recipe'] === 'community:oil')[0], (n) => /gradient/.test(String(n.props.style?.background ?? '')))[0].props.style.background;
    assert.match(gradient(), /linear-gradient/);
    assert.equal(gradient(), gradient());
    findAll(tree, (n) => n.props['data-dsh-images-category'] === 'fine-art')[0].props.onClick();

    // Editing one of the user's own: its category is among the choices, after the built-in nine.
    findAll(render(), (n) => n.props['data-dsh-images-recipe'] === 'mine:head')[0].props.onClick();
    tree = render();
    assert.match(collect(tree).join(' '), /Portrait/);
    findAll(tree, (n) => n.type === 'button' && collect(n).join('') === 'Edit')[0].props.onClick();
    tree = render();
    const select = findAll(tree, (n) => n.type === 'select' && n.props.value === 'portrait')[0];
    const options = findAll(select, (n) => n.type === 'option').map((n) => n.props.value);
    assert.equal(options.length, 10);
    assert.deepEqual(options.slice(-2), ['comic', 'portrait']);
  } finally {
    delete globalThis.localStorage;
  }
});

test('a category a source declared takes that source\'s name, tint and place in the row', async () => {
  const { exports, hooks } = await loadClient();
  const { ctx, seen } = fakeContext();
  exports.apply(ctx);
  const panel = seen.slots.find((s) => s.options.name === 'main').component;
  const stored = new Map([['dsh-images:tab', 'recipes']]);
  globalThis.localStorage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v) };
  const base = { summary: {}, tags: [], inputs: [], slots: [], params: {}, uses: 0, stats: {} };
  const recipes = [
    { ...base, ref: 'builtin:fig', origin: 'builtin', id: 'fig', title: { en: 'Fig' }, category: 'photo', prompt: 'p' },
    { ...base, ref: 'community:hero', origin: 'community', id: 'hero', title: { en: 'Hero' }, category: 'anime' },
    { ...base, ref: 'community:head', origin: 'community', id: 'head', title: { en: 'Head' }, category: 'portrait' },
    { ...base, ref: 'community:dish', origin: 'community', id: 'dish', title: { en: 'Dish' }, category: 'food' },
    { ...base, ref: 'community:app', origin: 'community', id: 'app', title: { en: 'App' }, category: 'ui' },
  ];
  const categories = [
    { key: 'portrait', label: { zh: '人像摄影', en: 'Portrait photography' }, tint: ['#111111', '#222222', '#ffffff'] },
    { key: 'anime', label: { zh: '动漫二次元' } },
    { key: 'photo', label: { en: 'Renamed' }, tint: ['#000000', '#000000', '#000000'] },
  ];
  globalThis.fetch = async (url) => {
    if (String(url).startsWith('/__dsh_images/recipes')) return { ok: true, json: async () => ({ ok: true, sources: [{ key: 'builtin', kind: 'builtin', count: 1 }, { key: 'community', kind: 'remote', default: true, count: 4 }], categories, recipes }) };
    return { ok: true, json: async () => ({ items: [], hasMore: false, total: 0 }) };
  };
  try {
    hooks.reset();
    panel({});
    await flush();
    await flush();
    hooks.rewind();
    const tree = panel({});
    // Built-in first, then the declared ones in the order declared, then the rest by name.
    assert.deepEqual(findAll(tree, (n) => n.props['data-dsh-images-category'] !== undefined).map((n) => n.props['data-dsh-images-category']), ['photo', 'portrait', 'anime', 'food', 'ui']);
    const chip = (key) => collect(findAll(tree, (n) => n.props['data-dsh-images-category'] === key)[0]).join('');
    // The source's name for it, in the other language when it has none in this one; a built-in one keeps its own.
    assert.deepEqual([chip('photo'), chip('portrait'), chip('anime'), chip('food'), chip('ui')], ['Photo', 'Portrait photography', '动漫二次元', 'Food', 'Ui']);
    const cover = (ref) => findAll(findAll(tree, (n) => n.props['data-dsh-images-recipe'] === ref)[0], (n) => /gradient/.test(String(n.props.style?.background ?? '')))[0].props.style;
    assert.match(cover('community:head').background, /#111111.*#222222/);
    assert.doesNotMatch(cover('builtin:fig').background, /#000000/);
  } finally {
    delete globalThis.localStorage;
  }
});
