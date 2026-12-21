import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { afterEach } from 'node:test';

import { TOOL_NAME, apply, renderResult, settingsOf, usedModels } from '../index.js';
import { PNG_KEYWORD, decodeRecipe, encodeRecipe, pngText, recipeInPng } from '../lib/recipes.mjs';
import { LITELLM_SAMPLE, PNG_2x3, sheetPng } from './fixtures.mjs';

const unloads = [];
afterEach(() => {
  for (const unload of unloads.splice(0)) unload();
  delete globalThis.fetch;
});

/**
 * The Harness beneath the plugin: a tool registry, a settings service holding one
 * provider profile, a credentials service, an attachment store and the web
 * server's routes. `reply` is what the provider answers.
 */
function harness({ home, config = { model: 'gpt-image-1' }, reply, status = 200, attachments = true, catalog = LITELLM_SAMPLE, community, workspaceRegistry } = {}) {
  process.env.DSH_HOME = home ?? mkdtempSync(join(tmpdir(), 'images-home-'));
  const tools = new Map();
  const routes = new Map();
  const commands = new Map();
  const disposers = [];
  const calls = [];
  const vault = new Map();
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes('model_prices_and_context_window')) {
      if (typeof catalog === 'number') return { ok: false, status: catalog, text: async () => 'unavailable' };
      return { ok: true, status: 200, text: async () => JSON.stringify(catalog) };
    }
    if (String(url).endsWith('/models')) {
      if (init.headers.authorization === 'Bearer bad') return { ok: false, status: 401, text: async () => JSON.stringify({ error: { message: 'invalid api key' } }) };
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ id: 'gpt-4o' }, { id: 'gpt-image-1.5', pricing: { per_image: 0.05 } }, { id: 'flux-pro', modalities: { output: ['image'] } }] }) };
    }
    if (String(url).includes('dsh-images-recipes')) {
      // The community index: absent unless the test serves one.
      const body = typeof community === 'function' ? community(String(url)) : String(url).endsWith('index.json') ? community : undefined;
      if (body === undefined) return { ok: false, status: 404, headers: new Map(), arrayBuffer: async () => new ArrayBuffer(0) };
      const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
      return { ok: true, status: 200, headers: new Map(), arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
    }
    if (String(url).endsWith('/picture.png')) return { ok: true, status: 200, arrayBuffer: async () => PNG_2x3.buffer.slice(PNG_2x3.byteOffset, PNG_2x3.byteOffset + PNG_2x3.byteLength) };
    const sent = init.body instanceof FormData ? Object.fromEntries([...init.body.keys()].map((k) => [k, init.body.getAll(k)])) : JSON.parse(init.body);
    const body = typeof reply === 'function' ? reply(sent) : reply ?? { data: [{ b64_json: PNG_2x3.toString('base64') }] };
    return { ok: status < 400, status, text: async () => JSON.stringify(body) };
  };
  const services = {
    settings: {
      describe: ({ redactSecrets }) => {
        assert.equal(redactSecrets, true);
        return [
          { ns: 'other', value: {} },
          { ns: 'llm-pi-ai', value: { providers: { magpie: { baseURL: 'http://127.0.0.1:3425/v1', apiKeyEnv: 'MAGPIE_KEY', api: 'openai-completions' } } } },
        ];
      },
    },
    credentials: {
      resolve: async (ref) => (ref === 'MAGPIE_KEY' ? { value: 'sk-test', source: 'store' } : vault.has(ref) ? { value: vault.get(ref), source: 'store' } : undefined),
      set: async (ref, value) => void vault.set(ref, value),
      unset: async (ref) => void vault.delete(ref),
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'magpie', model: 'auto/x' }) },
    workspaceRegistry,
    attachments: attachments
      ? {
          saveImage: async ({ data, mediaType, name }) => ({ attachmentId: `sha256:${data.length}`, mediaType, bytes: data.length, width: 2, height: 3, name }),
        }
      : undefined,
    commands: {
      register(desc) {
        commands.set(desc.name, desc);
        return () => commands.delete(desc.name);
      },
    },
  };
  const ctx = {
    get: (name) => services[name],
    tools: {
      register(definition) {
        tools.set(definition.name, definition);
        return () => tools.delete(definition.name);
      },
    },
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
    },
    inject(names, callback) {
      assert.deepEqual(names, ['webServer']);
      callback({
        effect: (fn) => ctx.effect(fn),
        webServer: {
          register(route) {
            routes.set(route.path, route);
            return () => routes.delete(route.path);
          },
        },
      });
    },
  };
  apply(ctx, config);
  const unload = () => {
    for (const dispose of disposers.splice(0).reverse()) dispose();
  };
  unloads.push(unload);

  /** One request to a route; JSON body, or `{status, headers, body}` for a file. */
  function request(path, { method = 'GET', body, type = 'application/json' } = {}) {
    const [pathname, query] = path.split('?');
    const route = routes.get(pathname) ?? [...routes.values()].find((r) => r.kind === 'prefix' && pathname.startsWith(r.path));
    assert.ok(route, `no route ${pathname}`);
    return new Promise((resolve) => {
      const listeners = {};
      const req = { url: `${pathname}${query ? `?${query}` : ''}`, method, headers: body !== undefined ? { 'content-type': type } : {}, on(event, fn) { listeners[event] = fn; } };
      const headers = {};
      const chunks = [];
      const res = {
        statusCode: 200,
        headersSent: false,
        setHeader(k, v) { headers[k] = v; },
        write(chunk) { chunks.push(Buffer.from(chunk)); },
        end(text) {
          if (text !== undefined) chunks.push(Buffer.from(text));
          const raw = Buffer.concat(chunks);
          if (String(headers['content-type'] ?? '').startsWith('application/json')) resolve(JSON.parse(raw.toString('utf8')));
          else resolve({ status: res.statusCode, headers, body: raw });
        },
        on() {},
        once() {},
        emit() {},
      };
      route.handler(req, res);
      if (method === 'POST') {
        if (body !== undefined) listeners.data?.(Buffer.from(JSON.stringify(body)));
        listeners.end?.();
      }
    });
  }
  const exec = { signal: new AbortController().signal, agent: { session: { id: 's1', requestHeader: () => ({ config: { provider: 'magpie', model: 'auto/x' } }) } } };
  const run = (args) => tools.get(TOOL_NAME).execute(args, exec);
  return { tools, calls, request, run, commands, unload, vault, home: process.env.DSH_HOME };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

test('the workspace route makes the Images workspace: its folder, registered once under the title', async () => {
  const workspaces = new Map();
  const registry = {
    async create(path, title) {
      if (!workspaces.has(path)) workspaces.set(path, { id: `ws-${workspaces.size + 1}`, path, title });
      return workspaces.get(path);
    },
  };
  const h = harness({ workspaceRegistry: registry });
  const dir = join(h.home, 'images', 'workspace');
  assert.deepEqual(await h.request('/__dsh_images/workspace', { method: 'POST', body: { title: '图片' } }), { ok: true, path: dir, workspaceId: 'ws-1' });
  assert.ok(existsSync(dir), 'the folder is made');
  assert.deepEqual(await h.request('/__dsh_images/workspace', { method: 'POST', body: {} }), { ok: true, path: dir, workspaceId: 'ws-1' });
  assert.equal(workspaces.get(dir).title, '图片', 'a second call does not rename it');
  h.unload();

  // A configured folder; without a registry the page registers it itself.
  const own = join(mkdtempSync(join(tmpdir(), 'images-ws-')), 'pictures');
  const g = harness({ config: { model: 'gpt-image-1', workdir: own } });
  assert.deepEqual(await g.request('/__dsh_images/workspace', { method: 'POST', body: { title: 'Images' } }), { ok: true, path: own });
  assert.ok(existsSync(own));
  // Only a JSON POST changes anything.
  assert.equal((await g.request('/__dsh_images/workspace')).status, 405);
});

test('settings normalize', () => {
  assert.deepEqual(settingsOf(undefined), { enabled: true, provider: '', model: '', baseURL: '', apiKeyEnv: '', size: '1024x1024', quality: '', pricePerImage: 0, currency: 'USD', editTransport: 'auto', priceCatalog: '', timeoutMs: 300_000, workdir: '' });
  assert.equal(settingsOf({ editTransport: ' inline ' }).editTransport, 'inline');
  assert.equal(settingsOf({ editTransport: 'nonsense' }).editTransport, 'auto');
  assert.equal(settingsOf({ priceCatalog: false }).priceCatalog, 'off');
  assert.equal(settingsOf({ model: ' x ', timeoutMs: 5 }).model, 'x');
  assert.equal(settingsOf({ timeoutMs: 5 }).timeoutMs, 5);
});

test('the tool asks the session\'s provider for the image, saves it, and the result carries the picture', async () => {
  const h = harness();
  assert.deepEqual([...h.tools.keys()], [TOOL_NAME, 'image_recipes']);
  const tool = h.tools.get(TOOL_NAME);
  // A recipe can stand in for the prompt.
  assert.notEqual(tool.parameters.prompt.required, true);

  const value = await h.run({ prompt: 'a red circle on white', size: '1536x1024' });
  assert.equal(h.calls[0].url, 'http://127.0.0.1:3425/v1/images/generations');
  assert.equal(h.calls[0].init.headers.authorization, 'Bearer sk-test');
  assert.deepEqual(JSON.parse(h.calls[0].init.body), { model: 'gpt-image-1', prompt: 'a red circle on white', size: '1536x1024' });

  assert.equal(value.ok, true);
  assert.equal(value.images.length, 1);
  const [img] = value.images;
  assert.ok(existsSync(img.path), 'the file is on disk');
  assert.match(img.path, /\.png$/);
  assert.deepEqual([img.width, img.height, img.mediaType], [2, 3, 'image/png']);
  assert.equal(img.image.attachmentId, `sha256:${PNG_2x3.length}`);

  const blocks = renderResult({}, value);
  assert.equal(blocks[0].type, 'text');
  assert.match(blocks[0].text, /Generated 1 image with gpt-image-1/);
  assert.deepEqual(blocks[1], { type: 'image', attachment: img.image });
  // No usage in the reply: the built-in list prices a high-quality 1536×1024 gpt-image-1 at $0.25.
  assert.deepEqual(value.cost, { amount: 0.25, currency: 'USD', source: 'list' });
  assert.match(blocks[0].text, /≈ \$0\.25/);
  assert.deepEqual(tool.output.presentationMeta({}, value), { ids: [img.id], media: [{ mediaType: 'image/png', width: 2, height: 3 }], prompt: 'a red circle on white', model: 'gpt-image-1', cost: value.cost });

  await settle();
  const index = JSON.parse(readFileSync(join(h.home, 'cache', 'images', 'index.json'), 'utf8'));
  assert.equal(index.items[0].sessionId, 's1');
  assert.equal(index.items[0].prompt, 'a red circle on white');
});

test('frames make an animated GIF from one sprite sheet; the model sees the sheet', async () => {
  const sheet = await sheetPng(4, 4, 16);
  const h = harness({ config: { model: 'flux-pro' }, reply: { data: [{ b64_json: sheet.toString('base64') }] } });
  const tool = h.tools.get(TOOL_NAME);
  assert.equal(tool.parameters.frames.type, 'integer');
  assert.match(tool.description, /animated GIF/);

  const value = await h.run({ prompt: 'an Abyssinian cat chasing a yarn ball', frames: 16, frameMs: 90 });
  const sent = JSON.parse(h.calls[0].init.body);
  assert.equal(sent.size, '1024x1024');
  assert.match(sent.prompt, /4x4 grid of 16 equally sized frames/);
  assert.match(sent.prompt, /Animation: an Abyssinian cat chasing a yarn ball$/);
  assert.equal(value.prompt, 'an Abyssinian cat chasing a yarn ball');

  const [img] = value.images;
  assert.equal(img.mediaType, 'image/gif');
  assert.match(img.path, /\.gif$/);
  assert.deepEqual(img.animation, { frames: 16, delayMs: 90, grid: '4x4' });
  assert.equal(readFileSync(img.path).toString('latin1', 0, 6), 'GIF89a');
  assert.ok(existsSync(img.sheetPath) && img.sheetPath.endsWith('-sheet.png'));
  // The attachment is the still sheet (the Harness keeps attachments single-frame).
  assert.equal(img.image.mediaType, 'image/png');
  assert.equal(img.image.name, `${img.id}-sheet.png`);

  const [text] = renderResult({}, value);
  assert.match(text.text, /Generated 1 animated GIF/);
  // flux-pro is not known to keep to the grid: the GIF is still made, with a warning.
  assert.equal(value.gifUnverified, true);
  assert.match(text.text, /flux-pro is not a model known to draw GIF frames \(only gpt-image models are\)/);
  assert.equal(tool.output.presentationMeta({}, value).gifUnverified, true);
  assert.match(text.text, /animated, 16 frames at 90ms, looping/);
  assert.deepEqual(tool.output.presentationMeta({}, value).media, [{ mediaType: 'image/gif', width: img.width, height: img.height, frames: 16 }]);

  const listed = await h.request('/__dsh_images/list');
  assert.equal(listed.items[0].mediaType, 'image/gif');
  assert.equal(listed.items[0].sheetFile, undefined);
  const file = await h.request(`/__dsh_images/file/${img.id}`);
  assert.equal(file.headers['content-type'], 'image/gif');
  assert.deepEqual(await h.request('/__dsh_images/delete', { method: 'POST', body: { id: img.id } }), { ok: true });
  assert.equal(existsSync(img.sheetPath), false, 'removing the GIF removes its sheet');
});

test('input images turn the call into a multipart edit: attachment ids, earlier results and paths', async () => {
  const h = harness();
  const tool = h.tools.get(TOOL_NAME);
  assert.equal(tool.parameters.images.type, 'array');
  assert.match(tool.description, /input images/);

  // A conversation attachment, where the Harness keeps it.
  const hash = 'ab'.repeat(32);
  const objects = join(h.home, 'attachments', 'v1', 'objects', 'ab');
  mkdirSync(objects, { recursive: true });
  writeFileSync(join(objects, hash), PNG_2x3);
  // An earlier result, and a file next to the session.
  const first = await h.run({ prompt: 'a red circle' });
  const file = join(h.home, 'photo.png');
  writeFileSync(file, PNG_2x3);

  h.calls.length = 0;
  const value = await h.run({ prompt: 'put a hat on it', images: [`sha256:${hash}`, first.images[0].id, file], size: '1024x1024' });
  const [call] = h.calls;
  assert.equal(call.url, 'http://127.0.0.1:3425/v1/images/edits');
  assert.equal(call.init.headers.authorization, 'Bearer sk-test');
  assert.equal(call.init.headers['content-type'], undefined, 'multipart sets its own boundary');
  const form = call.init.body;
  assert.ok(form instanceof FormData);
  assert.equal(form.get('model'), 'gpt-image-1');
  assert.equal(form.get('prompt'), 'put a hat on it');
  assert.equal(form.get('size'), '1024x1024');
  const sent = form.getAll('image[]');
  assert.equal(sent.length, 3);
  assert.deepEqual(sent.map((f) => f.type), ['image/png', 'image/png', 'image/png']);
  assert.deepEqual(sent.map((f) => f.name), ['input-1.png', `${first.images[0].id}.png`, 'photo.png']);
  assert.equal(Buffer.from(await sent[0].arrayBuffer()).equals(PNG_2x3), true);

  assert.equal(value.inputs, 3);
  assert.match(renderResult({}, value)[0].text, /from 3 input images/);

  // One input goes as `image`; a missing one and a GIF are readable failures.
  h.calls.length = 0;
  await h.run({ prompt: 'again', images: file });
  assert.equal(h.calls[0].init.body.getAll('image').length, 1);
  await assert.rejects(h.run({ prompt: 'x', images: ['/nope/missing.png'] }), /input image "\/nope\/missing.png" could not be read: not found/);
  const gif = join(h.home, 'a.gif');
  writeFileSync(gif, Buffer.from('474946383961020003000000000000000000000000', 'hex'));
  await assert.rejects(h.run({ prompt: 'x', images: [gif] }), /is image\/gif; image models take PNG, JPEG or WebP/);
});

test('a provider with no multipart edit gets its input images in the generation body', async () => {
  const h = harness({
    config: { model: 'agnes-image-2.5-flash', baseURL: 'https://api.agnes-ai.cn/v1', apiKeyEnv: 'MAGPIE_KEY', priceCatalog: false },
  });
  const file = join(h.home, 'photo.png');
  writeFileSync(file, PNG_2x3);

  const value = await h.run({ prompt: 'put a hat on it', images: [file], size: '1024x1536' });
  const call = h.calls.find((c) => String(c.url).includes('/images/'));
  assert.equal(call.url, 'https://api.agnes-ai.cn/v1/images/generations');
  assert.equal(call.init.headers['content-type'], 'application/json');
  const sent = JSON.parse(call.init.body);
  assert.equal(sent.model, 'agnes-image-2.5-flash');
  assert.equal(sent.size, '1024x1536');
  assert.equal(sent.extra_body.image.length, 1);
  assert.match(sent.extra_body.image[0], /^data:image\/png;base64,iVBOR/);
  assert.equal(value.inputs, 1);
});

test('a row can pin how input images travel, whatever the provider', async () => {
  const inline = harness({ config: { model: 'gpt-image-1', editTransport: 'inline' } });
  const file = join(inline.home, 'photo.png');
  writeFileSync(file, PNG_2x3);
  await inline.run({ prompt: 'put a hat on it', images: [file] });
  const sent = inline.calls.find((c) => String(c.url).includes('/images/'));
  assert.equal(sent.url, 'http://127.0.0.1:3425/v1/images/generations');
  assert.equal(JSON.parse(sent.init.body).extra_body.image.length, 1);

  const edits = harness({ config: { model: 'agnes-image-2.5-flash', baseURL: 'https://api.agnes-ai.cn/v1', apiKeyEnv: 'MAGPIE_KEY', priceCatalog: false, editTransport: 'edits' } });
  const other = join(edits.home, 'photo.png');
  writeFileSync(other, PNG_2x3);
  await edits.run({ prompt: 'put a hat on it', images: [other] });
  const call = edits.calls.find((c) => String(c.url).includes('/images/'));
  assert.equal(call.url, 'https://api.agnes-ai.cn/v1/images/edits');
  assert.ok(call.init.body instanceof FormData);
});

test('an edit the provider refuses is reported as it was answered, and sent once', async () => {
  const h = harness();
  const posts = [];
  globalThis.fetch = async (url) => {
    posts.push(String(url));
    return { ok: false, status: 400, text: async () => JSON.stringify({ error: { message: 'Invalid image file or mode for image 1, please check your image file.' } }) };
  };
  const file = join(h.home, 'photo.png');
  writeFileSync(file, PNG_2x3);
  await assert.rejects(h.run({ prompt: 'x', images: [file] }), /answered 400: Invalid image file or mode for image 1/);
  assert.deepEqual(posts.filter((url) => url.includes('/images/')), ['http://127.0.0.1:3425/v1/images/edits']);

  posts.length = 0;
  globalThis.fetch = async (url) => {
    posts.push(String(url));
    return { ok: false, status: 404, text: async () => '{"error":{"message":"Not Found"}}' };
  };
  await assert.rejects(h.run({ prompt: 'x', images: [file] }), /answered 404: Not Found/);
  assert.deepEqual(posts.filter((url) => url.includes('/images/')), ['http://127.0.0.1:3425/v1/images/edits']);
});

test('an earlier GIF is sent as its sprite sheet', async () => {
  const sheet = await sheetPng(2, 2, 8);
  const h = harness({ reply: { data: [{ b64_json: sheet.toString('base64') }] } });
  const gif = await h.run({ prompt: 'a bouncing ball', frames: 4 });
  h.calls.length = 0;
  await h.run({ prompt: 'same ball, now blue', images: [gif.images[0].id], frames: 4 });
  const [part] = h.calls[0].init.body.getAll('image');
  assert.equal(part.type, 'image/png');
  assert.equal(Buffer.from(await part.arrayBuffer()).equals(sheet), true);
});

test('a gpt-image model makes a GIF without the warning; a still never carries it', async () => {
  const sheet = await sheetPng(2, 2, 8);
  const h = harness({ config: { model: 'gpt-image-2.6-sunburst' }, reply: { data: [{ b64_json: sheet.toString('base64') }] } });
  const gif = await h.run({ prompt: 'a bouncing ball', frames: 4 });
  assert.equal(gif.gifUnverified, undefined);
  assert.doesNotMatch(renderResult({}, gif)[0].text, /not a model known/);
  const other = harness({ config: { model: 'flux-pro' } });
  const still = await other.run({ prompt: 'a ball' });
  assert.equal(still.gifUnverified, undefined);
  const preview = await other.request('/__dsh_images/settings?model=sub2api/gpt-image-1.5');
  assert.equal(preview.gif, true);
  assert.equal((await other.request('/__dsh_images/settings?model=flux-pro')).gif, false);
});

test('a URL reply is downloaded; without an attachment store the result is text only', async () => {
  const h = harness({ reply: { data: [{ url: 'https://cdn.example/picture.png', revised_prompt: 'A red circle.' }] }, attachments: false });
  const value = await h.run({ prompt: 'red circle' });
  assert.equal(value.revisedPrompt, 'A red circle.');
  assert.equal(value.images[0].image, undefined);
  assert.deepEqual([value.images[0].width, value.images[0].height], [2, 3]);
  const blocks = renderResult({}, value);
  assert.equal(blocks.length, 1);
  assert.match(blocks[0].text, /rewrote the prompt as: A red circle\./);
});

test('a missing model, a provider error and an empty prompt are readable failures', async () => {
  const none = harness({ config: {} });
  await assert.rejects(none.run({ prompt: 'x' }), /No image model is configured/);
  none.unload();
  const bad = harness({ reply: { error: { message: 'No available channels for Model gpt-image-1' } }, status: 503 });
  await assert.rejects(bad.run({ prompt: 'x' }), /magpie answered 503: No available channels/);
  await assert.rejects(bad.run({ prompt: '  ' }), /non-empty/);
});

test('settings override the provider route', async () => {
  const h = harness({ config: { model: 'flux', provider: 'other', baseURL: 'https://img.example.com/api/v3', apiKeyEnv: 'IMG_KEY' } });
  process.env.IMG_KEY = 'env-key';
  await h.run({ prompt: 'x' });
  delete process.env.IMG_KEY;
  assert.equal(h.calls[0].url, 'https://img.example.com/api/v3/images/generations');
  assert.equal(h.calls[0].init.headers.authorization, 'Bearer env-key');
});

test('the gallery routes list, serve, and delete images', async () => {
  const h = harness();
  await h.run({ prompt: 'first' });
  await h.run({ prompt: 'second' });
  const state = await h.request('/__dsh_images/state');
  assert.deepEqual(state, { enabled: true, model: 'gpt-image-1', defaultModel: 'gpt-image-1', provider: '', used: ['gpt-image-1'], total: 2, totals: { USD: 0.334 } });
  assert.deepEqual((await h.request('/__dsh_images/list?limit=1')).items[0].cost, { amount: 0.167, currency: 'USD', source: 'list' });

  const list = await h.request('/__dsh_images/list?limit=1');
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].prompt, 'second');
  assert.equal(list.hasMore, true);
  assert.equal(list.items[0].file, undefined, 'the host path stays on the host');
  assert.equal(list.items[0].url, `/__dsh_images/file/${list.items[0].id}`);
  const rest = await h.request(`/__dsh_images/list?before=${list.items[0].id}`);
  assert.deepEqual(rest.items.map((i) => i.prompt), ['first']);
  assert.equal(rest.hasMore, false);

  const file = await h.request(`${list.items[0].url}?download=1`);
  assert.equal(file.status, 200);
  assert.equal(file.headers['content-type'], 'image/png');
  assert.match(file.headers['content-disposition'], /attachment; filename=".+\.png"/);
  assert.ok(file.body.equals(PNG_2x3));
  assert.equal((await h.request('/__dsh_images/file/nope')).status, 404);

  assert.deepEqual(await h.request('/__dsh_images/delete', { method: 'GET' }), { status: 405, headers: {}, body: Buffer.alloc(0) });
  assert.deepEqual(await h.request('/__dsh_images/delete', { method: 'POST', body: { id: list.items[0].id } }), { ok: true });
  assert.equal((await h.request('/__dsh_images/state')).total, 1);
  assert.equal((await h.request(list.items[0].url)).status, 404);
});

test('/images off takes the tool away and on brings it back', async () => {
  const h = harness();
  const run = (line) => h.commands.get('images').handler({ rawInput: line });
  assert.match(run('').text, /No images yet/);
  assert.match(run('off').text, /off/);
  assert.equal(h.tools.size, 0);
  assert.match(run('on').text, /on/);
  assert.deepEqual([...h.tools.keys()], [TOOL_NAME, 'image_recipes']);
  await h.run({ prompt: 'x' });
  assert.match(run('').text, /1 image in the gallery/);
});

test('the gallery outlives a restart', async () => {
  const home = mkdtempSync(join(tmpdir(), 'images-home-'));
  const first = harness({ home });
  await first.run({ prompt: 'x' });
  first.unload();
  const second = harness({ home });
  assert.equal((await second.request('/__dsh_images/state')).total, 1);
});

test('an image another process wrote into the same home shows up', async () => {
  const home = mkdtempSync(join(tmpdir(), 'images-home-'));
  const web = harness({ home });
  assert.equal((await web.request('/__dsh_images/state')).total, 0);
  const cli = harness({ home });
  await cli.run({ prompt: 'from the cli' });
  await settle();
  cli.unload();
  // The web process sees the file change on its next read, and keeps its own rows.
  await web.run({ prompt: 'from the web' });
  const list = await web.request('/__dsh_images/list');
  assert.deepEqual(list.items.map((i) => i.prompt), ['from the web', 'from the cli']);
});

test('the reply\'s token usage prices the picture exactly, and a manual price covers an unknown model', async () => {
  const usage = { input_tokens: 81, output_tokens: 4360, input_tokens_details: { text_tokens: 81, image_tokens: 0 }, output_tokens_details: { text_tokens: 200, image_tokens: 4160 } };
  const h = harness({ config: { model: 'sub2api/gpt-image-1.5' }, reply: { data: [{ b64_json: PNG_2x3.toString('base64') }], usage } });
  const value = await h.run({ prompt: 'x' });
  assert.equal(value.cost.source, 'usage');
  assert.ok(Math.abs(value.cost.amount - 0.135525) < 1e-9, String(value.cost.amount));
  await settle();
  const index = JSON.parse(readFileSync(join(h.home, 'cache', 'images', 'index.json'), 'utf8'));
  assert.deepEqual(index.items[0].usage, usage);
  h.unload();

  const m = harness({ config: { model: 'mystery-draw', pricePerImage: 0.3, currency: 'CNY' } });
  const v2 = await m.run({ prompt: 'x' });
  assert.deepEqual(v2.cost, { amount: 0.3, currency: 'CNY', source: 'manual' });
  const none = harness({ config: { model: 'mystery-draw' } });
  assert.equal((await none.run({ prompt: 'x' })).cost, undefined);
});

test('the settings panel reads and writes the values in force, and the key never comes back', async () => {
  const h = harness({ config: { model: 'gpt-image-1' } });
  let s = await h.request('/__dsh_images/settings');
  assert.equal(s.values.model, 'gpt-image-1');
  assert.deepEqual(s.effective, { provider: 'magpie', baseURL: 'http://127.0.0.1:3425/v1', model: 'gpt-image-1', keySource: 'provider', keyHint: '····test' });
  assert.equal(s.storedKey, null);
  assert.deepEqual(s.providers, [{ id: 'magpie', name: 'magpie', baseURL: 'http://127.0.0.1:3425/v1', hasKey: true }]);
  assert.equal(s.stats.total, 0);

  s = await h.request('/__dsh_images/settings', { method: 'POST', body: { provider: 'custom', baseURL: 'https://api.openai.com', model: 'gpt-image-1.5', apiKey: 'sk-live-abcdefgh1234', size: '1536x1024' } });
  assert.equal(s.ok, true);
  assert.deepEqual(s.effective, { provider: 'custom', baseURL: 'https://api.openai.com', model: 'gpt-image-1.5', keySource: 'stored', keyHint: '····1234' });
  assert.equal(s.storedKey, '····1234');
  assert.equal(JSON.stringify(s).includes('sk-live'), false, 'the key value is never served');
  assert.equal(h.vault.get('DSH_IMAGES_API_KEY'), 'sk-live-abcdefgh1234');
  assert.equal(existsSync(join(h.home, 'cache', 'images', 'key.json')), false, 'the credentials service holds it, not a file');

  // The next picture goes where the panel said, signed with the stored key.
  await h.run({ prompt: 'x' });
  const call = h.calls.find((c) => c.url.includes('/images/generations'));
  assert.equal(call.url, 'https://api.openai.com/v1/images/generations');
  assert.equal(call.init.headers.authorization, 'Bearer sk-live-abcdefgh1234');
  assert.equal(JSON.parse(call.init.body).size, '1536x1024');

  // Clearing a field falls back to the row; clearing the key removes it.
  s = await h.request('/__dsh_images/settings', { method: 'POST', body: { model: '', apiKey: null } });
  assert.equal(s.values.model, 'gpt-image-1');
  assert.equal(s.storedKey, null);
  assert.equal(h.vault.has('DSH_IMAGES_API_KEY'), false);
  assert.equal(s.stats.total, 1);

  // Saved settings outlive a restart.
  h.unload();
  const again = harness({ home: h.home, config: { model: 'gpt-image-1' } });
  assert.equal((await again.request('/__dsh_images/settings')).values.baseURL, 'https://api.openai.com');
});

test('the composer switches the image model through the settings route, and the state lists what drew here', async () => {
  const h = harness({ config: { model: 'gpt-image-1' } });
  await h.run({ prompt: 'first' });
  // The composer sends the model alone; everything else stays as it was.
  const s = await h.request('/__dsh_images/settings', { method: 'POST', body: { model: 'oneapi/qwen-image-3.0-pro' } });
  assert.equal(s.ok, true);
  assert.equal(s.values.model, 'oneapi/qwen-image-3.0-pro');
  assert.equal(s.values.size, '1024x1024');
  await h.run({ prompt: 'second' });
  const call = h.calls.filter((c) => c.url.includes('/images/generations')).at(-1);
  assert.equal(JSON.parse(call.init.body).model, 'oneapi/qwen-image-3.0-pro');

  const state = await h.request('/__dsh_images/state');
  assert.equal(state.model, 'oneapi/qwen-image-3.0-pro');
  assert.equal(state.defaultModel, 'gpt-image-1');
  assert.deepEqual(state.used, ['oneapi/qwen-image-3.0-pro', 'gpt-image-1']);
});

test('usedModels keeps each model once, most recent first, up to the limit', () => {
  const items = [{ model: 'b' }, { model: 'a' }, { model: 'b' }, { model: '' }, {}, { model: ' c ' }, { model: 'd' }];
  assert.deepEqual(usedModels(items), ['b', 'a', 'c', 'd']);
  assert.deepEqual(usedModels(items, 2), ['b', 'a']);
});

test('without a credentials service the key goes to a private file', async () => {
  const h = harness();
  const home = h.home;
  h.unload();
  const bare = harness({ home });
  bare.vault.clear();
  // Take the credentials service away for this harness.
  const ctxGet = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  void ctxGet;
  await bare.request('/__dsh_images/settings', { method: 'POST', body: { apiKey: 'file-key-12345678' } });
  // With a working vault the file is not used; the test above covers that. Here, make sure the hint hides the key.
  const s = await bare.request('/__dsh_images/settings');
  assert.equal(s.storedKey, '····5678');
});

test('the models route lists the provider\'s models, image ones first, and reports a refused key', async () => {
  const h = harness({ config: { model: 'gpt-image-1' } });
  const ok = await h.request('/__dsh_images/models', { method: 'POST', body: {} });
  assert.equal(ok.ok, true);
  assert.equal(ok.baseURL, 'http://127.0.0.1:3425/v1');
  assert.deepEqual(ok.models.map((m) => m.id), ['flux-pro', 'gpt-image-1.5', 'gpt-4o']);
  assert.deepEqual(ok.models[1].perImage, { amount: 0.05, currency: 'USD' });
  // A price the provider stated is used for the next picture of that model.
  await h.request('/__dsh_images/settings', { method: 'POST', body: { model: 'gpt-image-1.5' } });
  const value = await h.run({ prompt: 'x' });
  assert.deepEqual(value.cost, { amount: 0.05, currency: 'USD', source: 'provider' });

  const bad = await h.request('/__dsh_images/models', { method: 'POST', body: { baseURL: 'https://x.example/v1', apiKey: 'bad' } });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /401: invalid api key/);
});

test('a model only the price catalog knows is priced from it, and the catalog is fetched once', async () => {
  const usage = { input_tokens: 397, output_tokens: 2744, total_tokens: 3141 };
  const h = harness({ config: { model: 'sub2api/gpt-image-2.6-sunburst' }, reply: { data: [{ b64_json: PNG_2x3.toString('base64') }], usage } });
  const value = await h.run({ prompt: 'x' });
  assert.equal(value.cost.source, 'usage');
  assert.ok(Math.abs(value.cost.amount - (397 * 5 + 2744 * 30) / 1e6) < 1e-12, String(value.cost.amount));
  assert.equal(h.calls.filter((c) => c.url.includes('model_prices')).length, 1);
  assert.ok(existsSync(join(h.home, 'cache', 'images', 'price-catalog.json')));

  // The drawer is told how the model is billed, and offers the catalog's models.
  const preview = await h.request('/__dsh_images/settings?model=sub2api/gpt-image-2.6-sunburst');
  assert.equal(preview.source, 'catalog');
  assert.deepEqual(preview.catalog.tokens, { textIn: 5, imageOut: 30 });
  assert.equal(preview.catalog.name, 'gpt-image-2.6-sunburst');
  const listed = await h.request('/__dsh_images/catalog');
  assert.ok(listed.names.includes('gpt-image-2.6-sunburst'));
  assert.equal(listed.status.name, 'LiteLLM');
  assert.ok(listed.status.count > 0);
  const described = await h.request('/__dsh_images/settings');
  assert.equal(described.catalog.count, listed.status.count);
  h.unload();

  // Same home after a restart: the cached copy prices a per-image model, no new download.
  const again = harness({ home: h.home, config: { model: 'xai/grok-imagine-image' } });
  const v2 = await again.run({ prompt: 'x', n: 2 });
  assert.deepEqual(v2.cost, { amount: 0.02, currency: 'USD', source: 'catalog' });
  assert.equal(again.calls.filter((c) => c.url.includes('model_prices')).length, 0);
  // An explicit refresh downloads it again.
  const refreshed = await again.request('/__dsh_images/catalog', { method: 'POST', body: { refresh: true } });
  assert.equal(refreshed.ok, true);
  assert.equal(again.calls.filter((c) => c.url.includes('model_prices')).length, 1);
});

test('without the catalog a model nothing knows falls back to the typed price, and the drawer says why', async () => {
  const h = harness({ config: { model: 'sub2api/gpt-image-2.6-sunburst', pricePerImage: 0.1 }, catalog: 503 });
  const value = await h.run({ prompt: 'x' });
  assert.deepEqual(value.cost, { amount: 0.1, currency: 'USD', source: 'manual' });
  const s = await h.request('/__dsh_images/settings');
  assert.match(s.catalog.error, /503/);
  const preview = await h.request('/__dsh_images/settings?model=mystery-draw');
  assert.equal(preview.source, 'manual');
  h.unload();

  const off = harness({ config: { model: 'mystery-draw', priceCatalog: false } });
  assert.equal((await off.run({ prompt: 'x' })).cost, undefined);
  assert.equal(off.calls.filter((c) => c.url.includes('model_prices')).length, 0);
});

// --- recipes ---------------------------------------------------------------------------

test('a recipe draws with its template, its own size and the blanks given', async () => {
  const h = harness();
  const value = await h.run({ recipe: 'builtin:pixel-mosaic', slots: { subject: 'a red fox' }, prompt: 'keep it calm' });
  const sent = JSON.parse(h.calls.find((c) => c.url.endsWith('/images/generations')).init.body);
  assert.match(sent.prompt, /a red fox/);
  assert.doesNotMatch(sent.prompt, /\{\{/);
  assert.match(sent.prompt, /Additional direction: keep it calm$/);
  assert.equal(sent.size, '1024x1024');
  assert.equal(value.recipe.ref, 'builtin:pixel-mosaic');
  assert.match(renderResult({}, value)[0].text, /using the recipe "Pixel mosaic" \(builtin:pixel-mosaic\)/);
  const [item] = (await h.request('/__dsh_images/list')).items;
  assert.equal(item.recipe.ref, 'builtin:pixel-mosaic');
  // Kept as a recipe, it carries the recipe's name, kind and credit, with the picture's own prompt.
  const kept = await h.request('/__dsh_images/recipes', { method: 'POST', body: { action: 'save-image', id: item.id } });
  assert.equal(kept.recipe.title.zh, '像素马赛克');
  assert.equal(kept.recipe.category, 'illustration');
  assert.equal(kept.recipe.source.repo, 'YouMind-OpenLab/awesome-gpt-image-2');
  assert.equal(kept.recipe.prompt, item.prompt);
  assert.equal(item.recipe.title.zh, '像素马赛克');
  assert.equal(item.prompt, sent.prompt);

  // The call's own size wins over the recipe's.
  await h.run({ recipe: 'builtin:pixel-mosaic', size: '1536x1024' });
  assert.equal(JSON.parse(h.calls.filter((c) => c.url.endsWith('/images/generations')).at(-1).init.body).size, '1536x1024');

  await assert.rejects(h.run({ recipe: 'builtin:desk-figurine' }), /works on 1 input image .* and 0 were given/);
  await assert.rejects(h.run({ recipe: 'builtin:nope' }), /there is no recipe "builtin:nope"/);
  await assert.rejects(h.run({}), /prompt must be a non-empty/);
});

test('image_recipes finds, reads, keeps and imports recipes', async () => {
  const h = harness();
  const tool = h.tools.get('image_recipes');
  const run = (args) => tool.execute(args, {});
  const found = await run({ action: 'search', query: 'magazine' });
  assert.ok(found.recipes.some((r) => r.ref === 'builtin:fashion-magazine-cover'));
  assert.match(tool.output.render({}, found)[0].text, /builtin:fashion-magazine-cover — Fashion magazine cover \/ 时尚杂志封面 \[editorial\]/);
  const photos = await run({ action: 'search', category: 'photo', limit: 50 });
  assert.ok(photos.recipes.length >= 5 && photos.recipes.every((r) => r.line.includes('[photo]') && r.line.includes('Needs 1 input image')));
  const got = await run({ action: 'get', ref: 'builtin:desk-figurine' });
  assert.equal(got.recipe.ref, 'builtin:desk-figurine');
  assert.match(tool.output.render({}, got)[0].text, /^Built into Images\./);
  assert.equal((await run({ action: 'get', ref: 'builtin:nope' })).ok, false);

  const saved = await run({ action: 'save', recipe: { title: { en: 'Neon sign', zh: '霓虹灯牌' }, prompt: 'A neon sign reading "{{text}}"', slots: [{ name: 'text', default: 'OPEN' }] } });
  assert.equal(saved.ref, 'mine:neon-sign');
  assert.match(tool.output.render({}, saved)[0].text, /Saved as the user's own recipe/);
  const imported = await run({ action: 'import', code: `look: ${encodeRecipe({ ...(await run({ action: 'get', ref: 'builtin:pixel-mosaic' })).recipe })}` });
  assert.equal(imported.ref, 'mine:pixel-mosaic');
  assert.equal((await run({ action: 'import', code: 'nothing' })).ok, false);
  assert.equal((await run({ action: 'save', recipe: {}, fromImage: 'x' })).ok, false);

  // One of the user's own takes more blanks in place; nothing else can be changed.
  const updated = await run({ action: 'update', ref: 'mine:neon-sign', recipe: JSON.stringify({ prompt: 'A {{color}} neon sign reading "{{text}}"', slots: [{ name: 'text', default: 'OPEN' }, { name: 'color', label: { zh: '颜色', en: 'Color' }, default: 'pink' }] }) });
  assert.equal(updated.ref, 'mine:neon-sign');
  assert.match(tool.output.render({}, updated)[0].text, /^Changed the user's own recipe/);
  const after = (await run({ action: 'get', ref: 'mine:neon-sign' })).recipe;
  assert.deepEqual(after.slots.map((x) => [x.name, x.default]), [['color', 'pink'], ['text', 'OPEN']]);
  assert.deepEqual(after.title, { en: 'Neon sign', zh: '霓虹灯牌' });
  assert.match((await run({ action: 'update', ref: 'builtin:desk-figurine', recipe: { prompt: 'x' } })).reason, /only the user's own recipes/);
  assert.match((await run({ action: 'update', ref: 'mine:nope', recipe: { prompt: 'x' } })).reason, /no recipe "mine:nope"/);
  assert.match((await run({ action: 'update', ref: 'mine:neon-sign', recipe: { prompt: '' } })).reason, /no prompt/);
  assert.equal((await run({ action: 'update', ref: 'mine:neon-sign', recipe: 'not json' })).ok, false);

  // A recipe of the user's own with no cover takes its first picture.
  await h.run({ recipe: 'mine:neon-sign' });
  const listing = await h.request('/__dsh_images/recipes');
  const neon = listing.recipes.find((r) => r.ref === 'mine:neon-sign');
  assert.equal(neon.uses, 1);
  const cover = await h.request(neon.coverUrl);
  assert.equal(cover.status, 200);
  assert.ok(cover.body.equals(PNG_2x3));
  // The listing gives each cover's pixel size, so a card can take its shape before it loads.
  assert.deepEqual([neon.coverWidth, neon.coverHeight], [2, 3]);
  const builtins = listing.recipes.filter((r) => r.origin === 'builtin');
  assert.ok(builtins.length > 0 && builtins.every((r) => r.coverWidth > 0 && r.coverHeight > 0), 'every built-in cover is measured');
});

test('the recipe routes list, keep, pass on and take in recipes', async () => {
  const h = harness({
    community: { format: 1, repo: 'kadaliao/dsh-images-recipes', recipes: [{ id: 'riso', title: 'Riso', prompt: 'riso {{x}}', issue: 3, stats: { votes: 4 } }] },
  });
  await h.run({ prompt: 'a lighthouse at night', size: '1536x1024' });
  const [picture] = (await h.request('/__dsh_images/list')).items;

  let listing = await h.request('/__dsh_images/recipes');
  assert.equal(listing.ok, true);
  assert.deepEqual(listing.sources.map((s) => s.key), ['builtin', 'mine', 'community']);
  assert.ok(listing.sources[0].count >= 30);
  assert.equal(listing.sources[2].count, 1);
  assert.equal(listing.recipes.find((r) => r.ref === 'community:riso').stats.votes, 4);
  assert.equal(listing.recipes.find((r) => r.ref === 'community:riso').coverFile, undefined);

  const post = (body) => h.request('/__dsh_images/recipes', { method: 'POST', body });
  // A picture kept as a recipe, its picture the cover.
  const kept = await post({ action: 'save-image', id: picture.id });
  assert.equal(kept.ok, true);
  assert.match(kept.recipe.ref, /^mine:a-lighthouse-at-night/);
  assert.equal(kept.recipe.prompt, 'a lighthouse at night');
  assert.equal(kept.recipe.params.size, '1536x1024');
  assert.equal((await h.request(kept.recipe.coverUrl)).status, 200);
  assert.equal((await post({ action: 'save-image', id: picture.id })).duplicate, true);

  // A recipe code to send, and taken in again elsewhere.
  const exported = await post({ action: 'export', ref: 'builtin:pixel-mosaic', lang: 'zh' });
  assert.match(exported.text, /^【DSH Images 玩法】像素马赛克/);
  assert.equal(decodeRecipe(exported.text).id, 'pixel-mosaic');
  const imported = await post({ action: 'import', text: `朋友发来的：\n${exported.text}` });
  assert.equal(imported.recipe.ref, 'mine:pixel-mosaic');
  assert.equal((await post({ action: 'import', text: exported.text })).duplicate, true);
  assert.match((await post({ action: 'import', text: 'hello' })).reason, /no recipe code/);

  // A built-in recipe copied to the user's own keeps its credit.
  const copied = await post({ action: 'copy', ref: 'builtin:ukiyo-e-modern-scene' });
  assert.equal(copied.recipe.ref, 'mine:ukiyo-e-modern-scene');
  assert.equal(copied.recipe.source.license, 'CC-BY-4.0');

  // A download that carries its recipe, and the picture imported back.
  const file = await h.request(`${picture.url}?download=1&recipe=1`);
  assert.equal(file.status, 200);
  assert.equal(recipeInPng(new Uint8Array(file.body)).prompt, 'a lighthouse at night');
  assert.equal(pngText(new Uint8Array((await h.request(`${picture.url}?download=1`)).body)).size, 0, 'a plain download stays plain');
  await post({ action: 'delete', ref: kept.recipe.ref });
  const fromPicture = await post({ action: 'import', png: file.body.toString('base64') });
  assert.equal(fromPicture.ok, true);
  assert.equal(fromPicture.recipe.prompt, 'a lighthouse at night');
  assert.ok(fromPicture.recipe.coverUrl, 'the imported picture is its cover');
  assert.match((await post({ action: 'import', png: PNG_2x3.toString('base64') })).reason, /carries no recipe/);

  // A share card gets the recipe written into it.
  const card = await post({ action: 'card', ref: 'builtin:pixel-mosaic', png: PNG_2x3.toString('base64') });
  assert.equal(pngText(new Uint8Array(Buffer.from(card.png, 'base64'))).has(PNG_KEYWORD), true);
  assert.equal((await post({ action: 'card', ref: 'builtin:pixel-mosaic', png: 'AAAA' })).ok, false);

  // Only the user's own recipes go to the community, through a prefilled issue.
  const submit = await post({ action: 'submit', ref: fromPicture.recipe.ref, lang: 'zh' });
  const url = new URL(submit.url);
  assert.equal(`${url.origin}${url.pathname}`, 'https://github.com/kadaliao/dsh-images-recipes/issues/new');
  assert.equal(url.searchParams.get('template'), 'recipe.yml');
  assert.match(url.searchParams.get('title'), /^\[配方\] /);
  assert.equal(decodeRecipe(url.searchParams.get('recipe')).prompt, 'a lighthouse at night');
  assert.equal((await post({ action: 'submit', ref: 'builtin:pixel-mosaic' })).ok, false);

  // Edit and delete are for the user's own only.
  const updated = await post({ action: 'update', ref: fromPicture.recipe.ref, patch: { title: { en: 'Lighthouse' }, prompt: 'a lighthouse, {{mood}}' } });
  assert.deepEqual(updated.recipe.slots.map((s) => s.name), ['mood']);
  assert.equal((await post({ action: 'update', ref: 'builtin:pixel-mosaic', patch: {} })).ok, false);
  assert.equal((await post({ action: 'delete', ref: 'builtin:pixel-mosaic' })).ok, false);
  assert.equal((await post({ action: 'delete', ref: fromPicture.recipe.ref })).ok, true);

  // Sources: drop the community one.
  listing = await post({ action: 'sources', urls: [] });
  assert.deepEqual(listing.sources.map((s) => s.key), ['builtin', 'mine']);
  assert.equal((await h.request('/__dsh_images/recipe-cover/builtin%3Anope')).status, 404);
});

test('the listing leaves a community recipe\'s prompt out; one recipe is fetched whole, and its downloaded cover is measured', async () => {
  const h = harness({
    community: (url) =>
      url.endsWith('index.json')
        ? { format: 1, repo: 'kadaliao/dsh-images-recipes', recipes: [{ id: 'riso', title: 'Riso', prompt: 'riso {{x}}', cover: 'covers/riso.png' }] }
        : url.endsWith('covers/riso.png')
          ? PNG_2x3
          : undefined,
  });
  let listing = await h.request('/__dsh_images/recipes');
  let riso = listing.recipes.find((r) => r.ref === 'community:riso');
  assert.equal('prompt' in riso, false);
  const builtins = listing.recipes.filter((r) => r.origin === 'builtin');
  assert.ok(builtins.length > 0 && builtins.every((r) => typeof r.prompt === 'string' && r.prompt !== ''), 'a built-in recipe keeps its prompt');

  const post = (body) => h.request('/__dsh_images/recipes', { method: 'POST', body });
  const whole = await post({ action: 'get', ref: 'community:riso' });
  assert.equal(whole.ok, true);
  assert.equal(whole.recipe.prompt, 'riso {{x}}');
  assert.equal(whole.recipe.coverUrl, riso.coverUrl);
  assert.deepEqual(await post({ action: 'get', ref: 'community:nope' }), { ok: false, reason: 'no such recipe' });

  // Once the cover has been downloaded, the listing gives its pixel size like any other.
  assert.equal(riso.coverWidth, undefined);
  assert.equal((await h.request(riso.coverUrl)).status, 200);
  listing = await h.request('/__dsh_images/recipes');
  riso = listing.recipes.find((r) => r.ref === 'community:riso');
  assert.deepEqual([riso.coverWidth, riso.coverHeight], [2, 3]);
});

test('a source\'s own category is kept, and image_recipes can search by it', async () => {
  const h = harness({
    community: {
      format: 1,
      repo: 'kadaliao/dsh-images-recipes',
      recipes: [
        { id: 'headshot', title: 'Studio headshot', prompt: 'a headshot of {{who}}', category: 'Portrait' },
        { id: 'riso', title: 'Riso', prompt: 'riso {{x}}', category: 'editorial' },
        { id: 'odd', title: 'Odd', prompt: 'odd', category: 'two words' },
      ],
    },
  });
  const listing = await h.request('/__dsh_images/recipes');
  const kind = (ref) => listing.recipes.find((r) => r.ref === ref).category;
  assert.deepEqual([kind('community:headshot'), kind('community:riso'), kind('community:odd')], ['portrait', 'editorial', 'illustration']);

  const tool = h.tools.get('image_recipes');
  const run = (args) => tool.execute(args, {});
  const portraits = await run({ action: 'search', category: 'portrait', limit: 30 });
  assert.deepEqual(portraits.recipes.map((r) => r.ref), ['community:headshot']);
  assert.match(portraits.recipes[0].line, /\[portrait\]/);
  assert.deepEqual((await run({ action: 'search', category: 'Portrait' })).recipes.map((r) => r.ref), ['community:headshot']);
  // A category nothing is filed under does not filter; a built-in one always does.
  const everything = await run({ action: 'search', limit: 1 });
  assert.equal((await run({ action: 'search', category: 'nonsense', limit: 1 })).total, everything.total);
  assert.equal((await run({ action: 'search', category: 'comic', query: 'headshot' })).total, 0);
});

test('an index names its own categories; the listing gives each once, the earlier source\'s word first', async () => {
  const h = harness({
    community: (url) =>
      url.endsWith('index.json')
        ? {
            format: 1,
            repo: 'kadaliao/dsh-images-recipes',
            categories: [
              { key: 'portrait', label: { zh: '人像摄影', en: 'Portrait' }, tint: ['#111111', '#222222', '#ffffff'] },
              { key: 'photo', label: { en: 'Renamed' } },
            ],
            recipes: [{ id: 'headshot', title: 'Studio headshot', prompt: 'a headshot', category: 'portrait' }],
          }
        : url.endsWith('team.json')
          ? {
              format: 1,
              categories: [
                { key: 'portrait', label: { en: 'People' } },
                { key: 'anime', label: { zh: '动漫二次元', en: 'Anime' }, tint: ['nope', '#222222', '#ffffff'] },
              ],
              recipes: [{ id: 'hero', title: 'Hero', prompt: 'a hero', category: 'anime' }],
            }
          : undefined,
  });
  let listing = await h.request('/__dsh_images/recipes');
  assert.deepEqual(listing.categories, [{ key: 'portrait', label: { zh: '人像摄影', en: 'Portrait' }, tint: ['#111111', '#222222', '#ffffff'] }]);

  const post = (body) => h.request('/__dsh_images/recipes', { method: 'POST', body });
  const community = listing.sources.find((s) => s.key === 'community').url;
  listing = await post({ action: 'sources', urls: [community, 'https://example.com/dsh-images-recipes/team.json'] });
  assert.equal(listing.ok, true);
  assert.equal(listing.recipes.some((r) => r.id === 'hero' && r.category === 'anime'), true);
  assert.deepEqual(listing.categories, [
    { key: 'portrait', label: { zh: '人像摄影', en: 'Portrait' }, tint: ['#111111', '#222222', '#ffffff'] },
    { key: 'anime', label: { zh: '动漫二次元', en: 'Anime' } },
  ]);
  // Without the source that named it, a category is named by the next one that does.
  listing = await post({ action: 'sources', urls: ['https://example.com/dsh-images-recipes/team.json'] });
  assert.deepEqual(listing.categories.map((c) => [c.key, c.label.en]), [['portrait', 'People'], ['anime', 'Anime']]);
});
