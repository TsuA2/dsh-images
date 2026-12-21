/**
 * The provider side of image generation: the OpenAI-compatible
 * `POST /images/generations` request and its reply, with no Harness types.
 *
 * @module @kadaliao/dsh-images/lib/provider
 */

/** Sizes the tool suggests; a provider may take others, so they are not enforced. */
export const SIZES = ['1024x1024', '1536x1024', '1024x1536'];

/**
 * The images endpoint for a provider's base URL. A base that already names an
 * API version (`…/v1`) gets `/images/generations`; one that does not (an
 * Anthropic-style base) gets `/v1/images/generations`.
 * @param {string} baseURL
 * @returns {string}
 */
export function imagesEndpoint(baseURL) {
  const base = String(baseURL ?? '').trim().replace(/\/+$/, '');
  if (base === '') return '';
  return /\/v\d+[a-z]*$/i.test(base) ? `${base}/images/generations` : `${base}/v1/images/generations`;
}

/**
 * The edits endpoint (images in, images out) for a provider's base URL, on the
 * same rule as `imagesEndpoint`.
 * @param {string} baseURL
 * @returns {string}
 */
export function editsEndpoint(baseURL) {
  const generations = imagesEndpoint(baseURL);
  return generations === '' ? '' : generations.replace(/\/generations$/, '/edits');
}

/**
 * Input images one call may carry. 方舟 Seedream-4.0 收 14 张、5.5/5.0 收 10 张；
 * 这里按各家最宽值放行，真正的上限在 buildInlineImageBody 里按方言收紧。
 */
export const MAX_INPUT_IMAGES = 16;
/** Media types an input image may be. 方舟另外收 webp/bmp/tiff/gif/heic/heif。 */
export const INPUT_TYPES = [
  'image/png', 'image/jpeg', 'image/webp',
  'image/bmp', 'image/tiff', 'image/gif', 'image/heic', 'image/heif',
];

/**
 * The multipart body of `POST /images/edits`: the JSON request's fields, then
 * the input images — `image` for one, `image[]` for several, as OpenAI takes them.
 * @param {Record<string, unknown>} body - `buildRequest(...)`.
 * @param {{bytes: Uint8Array, mediaType: string, name: string}[]} images
 * @returns {FormData}
 */
export function buildEditForm(body, images) {
  const form = new FormData();
  for (const [key, value] of Object.entries(body)) form.append(key, String(value));
  const field = images.length > 1 ? 'image[]' : 'image';
  for (const img of images) form.append(field, new Blob([img.bytes], { type: img.mediaType }), img.name);
  return form;
}

/**
 * Hosts whose image API takes its input images inside the generation body and
 * offers no multipart edit of its own (Agnes takes them as `extra_body.image`,
 * on `api.agnes-ai.cn` and on `apihub.agnes-ai.com`).
 */
const INLINE_IMAGE_HOSTS = ['agnes-ai.cn', 'agnes-ai.com'];

/**
 * 方舟 ModelArk 的图片接口（`/api/v3/images/generations`）只借用 OpenAI 的路径形状，
 * 字段语义是自己的：参考图放在 body 顶层的 `image`、组图用 `sequential_image_generation`、
 * 没有 `quality`、`n` 只被当成“最多几张”。国内站是 `*.volces.com`，海外站是
 * `*.bytepluses.com`；自定义反代换掉了域名，所以模型 id 前缀也算证据。
 */
const ARK_IMAGE_HOSTS = ['volces.com', 'bytepluses.com'];
const ARK_MODEL_PREFIXES = ['doubao-seedream', 'doubao-seededit', 'seedream', 'seededit'];

/**
 * Which image dialect a request speaks.
 * @param {string} baseURL
 * @param {string} [model]
 * @returns {'ark'|'default'}
 */
export function imageDialectOf(baseURL, model) {
  const base = String(baseURL ?? '').toLowerCase();
  if (ARK_IMAGE_HOSTS.some((host) => base.includes(host))) return 'ark';
  const id = String(model ?? '').trim().toLowerCase().split('/').pop() ?? '';
  if (id !== '' && ARK_MODEL_PREFIXES.some((prefix) => id.startsWith(prefix))) return 'ark';
  return 'default';
}

/**
 * Whether a provider takes input images in the generation body rather than
 * through `POST /images/edits`.
 * @param {string} baseURL
 * @returns {boolean}
 */
export function prefersInlineImages(baseURL, model) {
  const base = String(baseURL ?? '').toLowerCase();
  return INLINE_IMAGE_HOSTS.some((host) => base.includes(host)) || imageDialectOf(baseURL, model) === 'ark';
}

/**
 * One input image as a data URI, which is how a generation body carries it.
 * @param {{bytes: Uint8Array, mediaType: string}} image
 * @returns {string}
 */
export function dataUriOf(image) {
  return `data:${image.mediaType};base64,${Buffer.from(image.bytes).toString('base64')}`;
}

/**
 * The `/images/generations` body that carries its input images, for a provider
 * with no multipart edit: the same fields, plus `extra_body.image`.
 * @param {Record<string, unknown>} body - `buildRequest(...)`.
 * @param {{bytes: Uint8Array, mediaType: string}[]} images
 * @returns {Record<string, unknown>}
 */
/**
 * 方舟参考图的硬约束（各 Seedream 版本一致的最严值）。插件不拦，方舟会以
 * InvalidParameter 回绝，所以在发请求前先给出可读的原因。
 */
/** 方舟各档参考图张数上限（官方文档：4.0 收 14 张，5.5/5.0 收 10 张）。 */
const ARK_MAX_INPUT_IMAGES_4 = 14;
const ARK_MAX_INPUT_IMAGES_5 = 10;
const ARK_MAX_INPUT_BYTES = 30 * 1024 * 1024;
const ARK_MAX_INPUT_PIXELS = 36_000_000;
const ARK_INPUT_TYPES = [
  'image/jpeg', 'image/png', 'image/webp',
  'image/bmp', 'image/tiff', 'image/gif', 'image/heic', 'image/heif',
];

/**
 * 某个模型最多能带几张参考图。
 * @param {string} [model]
 * @returns {number}
 */
function isArk40(model) {
  const id = String(model ?? '').trim().toLowerCase().split('/').pop() ?? '';
  return /(?:seedream|seededit)-4(?:[.-]0)?(?:[-.](?:20)?\d{6}|[-.]\d{8})?$/.test(id) || /(?:seedream|seededit)-4\.0(?:$|[-.])/.test(id) || id === 'seedream-4' || id === 'seededit-4';
}

export function arkMaxInputImages(model) {
  // Only Seedream / SeedEdit 4.0 takes 14 references; every other Ark image model uses the stricter 10.
  return isArk40(model) ? ARK_MAX_INPUT_IMAGES_4 : ARK_MAX_INPUT_IMAGES_5;
}

/**
 * Whether the model supports Seedream-4.0's sequential (group) generation. Only 4.0 does;
 * 5.5 / 5.0-pro / 5.0-flash reject sequential_image_generation.
 * @param {string} [model]
 * @returns {boolean}
 */
export function arkSupportsSequential(model) {
  return isArk40(model);
}

/**
 * Whether a reference image can go to 方舟 as it is.
 * @param {{bytes: Uint8Array, mediaType: string, name?: string}} image
 * @returns {string} '' when fine, else the reason
 */
export function arkInputProblem(image) {
  const type = String(image?.mediaType ?? '');
  if (!ARK_INPUT_TYPES.includes(type)) return `方舟不收 ${type || '未知格式'} 参考图（收 jpeg/png/webp/bmp/tiff/gif/heic/heif）`;
  const size = image?.bytes?.byteLength ?? 0;
  if (size > ARK_MAX_INPUT_BYTES) return `方舟参考图上限 30MB，这张 ${(size / 1048576).toFixed(1)}MB`;
  const { width, height } = dimensionsOf(image.bytes);
  if (width > 0 && height > 0) {
    if (width <= 14 || height <= 14) return `方舟参考图宽高需 >14px，这张 ${width}x${height}`;
    const ratio = width / height;
    if (ratio < 1 / 16 || ratio > 16) return `方舟参考图宽高比超出 [1/16, 16]，这张 ${width}x${height}`;
    const pixels = width * height;
    if (pixels > ARK_MAX_INPUT_PIXELS) return `方舟参考图总像素上限 3600 万，这张 ${width}x${height}`;
  }
  return '';
}

export function buildInlineImageBody(body, images, baseURL, model) {
  if (imageDialectOf(baseURL, model ?? body?.model) === 'ark') {
    const resolvedModel = model ?? body?.model;
    const limit = arkMaxInputImages(resolvedModel);
    if (images.length > limit) {
      throw new Error(`方舟这个模型一次最多 ${limit} 张参考图，这次给了 ${images.length} 张`);
    }
    for (const image of images) {
      const problem = arkInputProblem(image);
      if (problem !== '') throw new Error(`${problem}${image?.name ? `（${image.name}）` : ''}`);
    }
    // 方舟的图生图仍是 /images/generations：参考图进 body 顶层，单图给 string、多图给 string[]。
    const uris = images.map(dataUriOf);
    const ark = { ...body, image: uris.length === 1 ? uris[0] : uris };
    const group = Number(ark?.sequential_image_generation_options?.max_images) || 1;
    if (group > 1 && arkSupportsSequential(resolvedModel) && images.length + group > 15) {
      throw new Error(`Seedream-4.0 组图要求 参考图数 + 生成数 ≤ 15；当前 ${images.length} + ${group} = ${images.length + group}`);
    }
    return ark;
  }
  return { ...body, extra_body: { image: images.map(dataUriOf) } };
}

/**
 * The request body. Empty fields are left out so a provider that does not take
 * them is not asked to.
 * @param {{model: string, prompt: string, size?: string, quality?: string, n?: number}} request
 * @returns {Record<string, unknown>}
 */
export function buildRequest(request) {
  const body = { model: request.model, prompt: request.prompt };
  const n = Number(request.n);
  const count = Number.isInteger(n) && n > 1 ? Math.min(n, 4) : 0;
  const size = String(request.size ?? '').trim();
  if (size !== '' && size !== 'auto') body.size = size;
  if (imageDialectOf(request.baseURL, request.model) === 'ark') {
    // Explicitly ask for URLs (valid 24h), turn off the AI watermark, and omit quality (Ark has no such field).
    body.response_format = 'url';
    body.watermark = false;
    // Only Seedream-4.0 supports sequential (group) generation; 5.5 / 5.0 reject sequential_image_generation.
    if (count > 0 && arkSupportsSequential(request.model)) {
      body.sequential_image_generation = 'auto';
      body.sequential_image_generation_options = { max_images: count };
    }
    return body;
  }
  if (count > 0) body.n = count;
  const quality = String(request.quality ?? '').trim();
  if (quality !== '' && quality !== 'auto') body.quality = quality;
  return body;
}

/**
 * The images in a reply: inline bytes or a URL each, with the provider's
 * rewritten prompt when it gives one. Throws with the provider's own message
 * on an error body.
 * @param {unknown} json - the parsed reply.
 * @returns {{b64?: string, url?: string, revisedPrompt?: string}[]}
 */
export function parseReply(json) {
  if (!json || typeof json !== 'object') throw new Error('the provider returned no JSON');
  if (json.error) throw new Error(errorMessage(json));
  const data = Array.isArray(json.data) ? json.data : Array.isArray(json.images) ? json.images : [];
  const out = [];
  for (const row of data) {
    if (!row || typeof row !== 'object') continue;
    const b64 = typeof row.b64_json === 'string' ? row.b64_json : typeof row.b64 === 'string' ? row.b64 : '';
    const url = typeof row.url === 'string' ? row.url : '';
    if (b64 === '' && url === '') continue;
    const item = {};
    if (b64 !== '') item.b64 = b64;
    else item.url = url;
    if (typeof row.revised_prompt === 'string' && row.revised_prompt.trim() !== '') item.revisedPrompt = row.revised_prompt.trim();
    out.push(item);
  }
  if (out.length === 0) throw new Error('the provider returned no image');
  return out;
}

/**
 * The readable message of an error reply, whatever shape the provider uses.
 * @param {unknown} json
 * @returns {string}
 */
export function errorMessage(json) {
  if (!json || typeof json !== 'object') return typeof json === 'string' && json !== '' ? json.slice(0, 300) : 'request failed';
  const e = json.error;
  if (typeof e === 'string') return e;
  if (e && typeof e === 'object') {
    if (typeof e.message === 'string' && e.message !== '') return e.message;
    if (typeof e.msg === 'string') return e.msg;
  }
  if (typeof json.message === 'string' && json.message !== '') return json.message;
  if (typeof json.detail === 'string' && json.detail !== '') return json.detail;
  return 'request failed';
}

/**
 * The media type the first bytes declare, or undefined.
 * @param {Uint8Array} bytes
 * @returns {'image/png'|'image/jpeg'|'image/webp'|'image/gif'|'image/bmp'|'image/tiff'|'image/heic'|'image/heif'|undefined}
 */
export function sniffMediaType(bytes) {
  if (!bytes || bytes.length < 12) return undefined;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return 'image/webp';
  // BMP: 'BM' + 4 字节文件长度 + 4 字节保留位全 0
  if (bytes[0] === 0x42 && bytes[1] === 0x4d && bytes[6] === 0 && bytes[7] === 0 && bytes[8] === 0 && bytes[9] === 0) return 'image/bmp';
  // TIFF: 'II*\0'（小端）或 'MM\0*'（大端）
  if (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) return 'image/tiff';
  if (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a) return 'image/tiff';
  // HEIC/HEIF: 第 4–7 字节 'ftyp'，其后 brand
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]).toLowerCase();
    if (brand === 'heic' || brand === 'heix' || brand === 'heim' || brand === 'heis') return 'image/heic';
    if (brand === 'mif1' || brand === 'msf1' || brand === 'heif') return 'image/heif';
  }
  return undefined;
}

/** The file extension of a media type. */
export function extensionOf(mediaType) {
  return {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
    'image/bmp': 'bmp', 'image/tiff': 'tif', 'image/heic': 'heic', 'image/heif': 'heif',
  }[mediaType] ?? 'png';
}

/**
 * Pixel size read from the header of a PNG, JPEG, GIF or (lossy/lossless/extended)
 * WebP; `{width: 0, height: 0}` when it cannot be read.
 * @param {Uint8Array} bytes
 * @returns {{width: number, height: number}}
 */
export function dimensionsOf(bytes) {
  const none = { width: 0, height: 0 };
  if (!bytes || bytes.length < 24) return none;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = sniffMediaType(bytes);
  if (type === 'image/png') return { width: view.getUint32(16), height: view.getUint32(20) };
  if (type === 'image/gif') return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
  if (type === 'image/webp') {
    const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    if (chunk === 'VP8 ' && bytes.length >= 30) return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    if (chunk === 'VP8L' && bytes.length >= 25) {
      const b = view.getUint32(21, true);
      return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
    }
    if (chunk === 'VP8X' && bytes.length >= 30) {
      return {
        width: 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)),
        height: 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)),
      };
    }
    return none;
  }
  if (type === 'image/jpeg') {
    let at = 2;
    while (at + 9 < bytes.length) {
      if (bytes[at] !== 0xff) {
        at += 1;
        continue;
      }
      const marker = bytes[at + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        at += 2;
        continue;
      }
      const length = view.getUint16(at + 2);
      if ((marker >= 0xc0 && marker <= 0xcf) && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: view.getUint16(at + 5), width: view.getUint16(at + 7) };
      }
      at += 2 + length;
    }
  }
  return none;
}
