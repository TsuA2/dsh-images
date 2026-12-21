import assert from 'node:assert/strict';
import test from 'node:test';

import { PNG_2x3 } from './fixtures.mjs';
import { arkMaxInputImages, arkSupportsSequential, buildInlineImageBody, buildRequest, imageDialectOf } from '../lib/provider.mjs';

const ARK = 'https://ark.cn-beijing.volces.com/api/v3';
const bigPng = Buffer.alloc(32);
bigPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
bigPng.writeUInt32BE(1536, 16);
bigPng.writeUInt32BE(1024, 20);
const image = { bytes: bigPng, mediaType: 'image/png', name: 'a.png' };

test('Ark dialect is detected from hosts, model ids and vendor-prefixed model ids', () => {
  assert.equal(imageDialectOf(ARK, 'doubao-seedream-5-5-261028'), 'ark');
  assert.equal(imageDialectOf('https://ark.ap-southeast.bytepluses.com/api/v3', 'x'), 'ark');
  assert.equal(imageDialectOf('https://relay.example/v1', 'ark/doubao-seedream-5-5'), 'ark');
  assert.equal(imageDialectOf('https://api.openai.com/v1', 'gpt-image-2.6-sunburst'), 'default');
});

test('Seedream 5.x never sends sequential generation; 4.0 does', () => {
  const five = buildRequest({ model: 'doubao-seedream-5-5-261028', prompt: 'p', n: 3, size: '2K', quality: 'high', baseURL: ARK });
  assert.deepEqual(five, { model: 'doubao-seedream-5-5-261028', prompt: 'p', size: '2K', response_format: 'url', watermark: false });
  assert.equal(arkSupportsSequential('doubao-seedream-5-5-261028'), false);
  assert.equal(arkSupportsSequential('doubao-seedream-5-0-flash-260915'), false);
  assert.equal(arkSupportsSequential('doubao-seedream-4-0-20260415'), true);

  const four = buildRequest({ model: 'doubao-seedream-4-0-20260415', prompt: 'p', n: 3, size: '2K', baseURL: ARK });
  assert.deepEqual(four.sequential_image_generation_options, { max_images: 3 });
  assert.equal(four.quality, undefined);
  assert.equal(four.n, undefined);
});

test('Ark reference limits and media types are checked before sending', () => {
  assert.equal(arkMaxInputImages('doubao-seedream-5-5-261028'), 10);
  assert.equal(arkMaxInputImages('doubao-seedream-4-0-20260415'), 14);
  assert.equal(arkMaxInputImages('ark/doubao-seedream-4-5-251128'), 10);

  const body = buildRequest({ model: 'doubao-seedream-4-0-20260415', prompt: 'p', n: 2, size: '2K', baseURL: ARK });
  assert.throws(() => buildInlineImageBody(body, Array(14).fill(image), ARK, 'doubao-seedream-4-0-20260415'), /≤ 15/);
  assert.throws(() => buildInlineImageBody(
    buildRequest({ model: 'doubao-seedream-5-5-261028', prompt: 'p', size: '2K', baseURL: ARK }),
    Array(11).fill(image), ARK, 'doubao-seedream-5-5-261028',
  ), /最多 10 张/);
});
