/**
 * Browser-side Aliyun OSS attachment uploader for Educoder common homework submissions.
 *
 * Decrypts AES-256-CBC STS credentials returned by `/buckets/get_attachment_token.json`,
 * signs direct `PUT` uploads with OSS v1 HMAC-SHA1 signatures, and passes dynamic Educoder
 * callback headers so the platform registers and returns an `att-*` attachment identifier.
 */

import { abortError } from '../core/utils.js';
import { resolveApiBase } from '../core/site.js';

const STS_KEY = 'bf3c199c2470cb477d907b1e0917c17b';
const STS_IV = '5183666c72eec9e4';

/** Encodes a string into UTF-8 `Uint8Array` bytes. */
function utf8(text) {
  return new TextEncoder().encode(String(text ?? ''));
}

/** Encodes an `ArrayBuffer` or `Uint8Array` into Base64 in safe chunks. */
function toBase64(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** Encodes a UTF-8 string (including non-ASCII filenames) into Base64 safely. */
function encodeUtf8Base64(text) {
  return toBase64(utf8(text));
}

/** Decodes a Base64 string into a `Uint8Array`. */
function fromBase64(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Returns WebCrypto `SubtleCrypto`, throwing an actionable error when unavailable (e.g., plain HTTP). */
function requireSubtle() {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('当前页面不支持加密上传（需 HTTPS 环境）');
  }
  return subtle;
}

/** Generates an RFC 4122 v4 UUID with safe fallbacks for older or non-secure browser contexts. */
function generateUuid() {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  if (typeof cryptoApi?.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    cryptoApi.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, ch => {
    const rand = Math.floor(Math.random() * 16);
    const val = ch === 'x' ? rand : (rand & 0x3) | 0x8;
    return val.toString(16);
  });
}

/** Normalizes an OSS endpoint string (with or without URL scheme) into `{ protocol, host }`. */
function normalizeEndpoint(rawEndpoint) {
  const raw = String(rawEndpoint || '').trim();
  if (!raw) throw new Error('附件上传凭证无效');
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  const url = new URL(withScheme);
  return {
    protocol: url.protocol === 'http:' ? 'http:' : 'https:',
    host: url.host,
  };
}

/** Decrypts AES-256-CBC STS credentials returned by `/buckets/get_attachment_token.json`. */
export async function decryptSts(blob) {
  if (typeof blob !== 'string' || !blob.trim()) {
    throw new Error('附件上传凭证无效');
  }
  const subtle = requireSubtle();
  let creds;
  try {
    const key = await subtle.importKey('raw', utf8(STS_KEY), { name: 'AES-CBC' }, false, ['decrypt']);
    const plain = await subtle.decrypt({ name: 'AES-CBC', iv: utf8(STS_IV) }, key, fromBase64(blob.trim()));
    creds = JSON.parse(new TextDecoder().decode(plain));
  } catch {
    throw new Error('附件上传凭证无效');
  }
  if (
    !creds
    || typeof creds !== 'object'
    || !creds.access_key_id
    || !creds.access_key_secret
    || !creds.security_token
    || !creds.bucket
    || !creds.end_point
  ) {
    throw new Error('附件上传凭证无效');
  }
  return creds;
}

/** Computes an OSS v1 HMAC-SHA1 request signature over canonicalized `x-oss-*` headers and resource. */
export async function ossSign({ method, contentType, date, ossHeaders = {}, resource, secret }) {
  const subtle = requireSubtle();
  const canonical = Object.entries(ossHeaders)
    .map(([name, value]) => [name.toLowerCase(), String(value ?? '').trim()])
    .filter(([name]) => name.startsWith('x-oss-'))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}:${value}\n`)
    .join('');
  const stringToSign = `${method}\n\n${contentType}\n${date}\n${canonical}${resource}`;
  const key = await subtle.importKey('raw', utf8(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const signature = await subtle.sign('HMAC', key, utf8(stringToSign));
  return toBase64(signature);
}

/**
 * Uploads one attachment directly to OSS and returns `{ id, payload }` from the Educoder callback.
 *
 * @param {object} options
 * @param {object} options.creds Decrypted STS credentials from `decryptSts()`.
 * @param {string} options.filename Display filename passed to the platform callback.
 * @param {string|Uint8Array|Blob} [options.content] File content (preferred).
 * @param {string|Uint8Array|Blob} [options.body] Prebuilt request body fallback.
 * @param {string} [options.mime] Content-Type signed and sent with the PUT request.
 * @param {string} [options.login] Active Educoder user login/zzud for callback attribution.
 * @param {string} [options.diskDirectory] Target OSS directory prefix.
 * @param {Function} options.request HTTP transport function (`gmRequest` compatible).
 * @param {string} [options.apiBase] Platform API base URL for callback URL construction.
 * @param {AbortSignal|null} [options.signal] Optional cooperative cancellation signal.
 */
export async function uploadAttachment({
  creds,
  filename,
  content,
  body,
  mime = 'text/plain; charset=utf-8',
  login = '',
  diskDirectory = '',
  request,
  apiBase = resolveApiBase(),
  signal = null,
}) {
  if (signal?.aborted) throw abortError();
  if (typeof request !== 'function') throw new Error('缺少请求发送器');

  const safeName = String(filename || 'attachment.txt').trim() || 'attachment.txt';
  const resolvedDir = String(diskDirectory || creds.disk_directory || new Date().toISOString().slice(0, 7).replace('-', '/'))
    .replace(/^\/+|\/+$/g, '');
  const resolvedLogin = String(login || creds.login || '');
  const key = `${resolvedDir}/${generateUuid()}.dm`;
  const { protocol, host } = normalizeEndpoint(creds.end_point);
  const url = `${protocol}//${creds.bucket}.${host}/${key}`;
  const date = new Date().toUTCString();

  // Derive callback target dynamically from the active site's API base (public or intranet).
  const normalizedBase = String(apiBase || resolveApiBase()).replace(/\/+$/, '');
  const callback = {
    callbackUrl: `${normalizedBase}/buckets/callback.json`,
    callbackBody: 'bucket=${bucket}&object=${object}&etag=${etag}&size=${size}&mimeType=${mimeType}'
      + `&my_var=\${x:my_var}&container_type=Attachment&login=${encodeURIComponent(resolvedLogin)}`
      + `&description=&realFileName=false&file_name=${encodeURIComponent(safeName)}`
      + `&disk_directory=${encodeURIComponent(resolvedDir)}`,
    callbackHost: new URL(normalizedBase).host,
  };
  const ossHeaders = {
    'x-oss-security-token': creds.security_token,
    'x-oss-callback': encodeUtf8Base64(JSON.stringify(callback)),
    'x-oss-callback-var': encodeUtf8Base64(JSON.stringify({ 'x:id': safeName, 'x:my_var': '' })),
  };
  const signature = await ossSign({
    method: 'PUT',
    contentType: mime,
    date,
    ossHeaders,
    resource: `/${creds.bucket}/${key}`,
    secret: creds.access_key_secret,
  });

  const rawSource = body !== undefined ? body : content;
  const uploadBody = typeof rawSource === 'string'
    ? (typeof Blob === 'function' ? new Blob([rawSource], { type: mime }) : utf8(rawSource))
    : rawSource;

  const res = await request({
    method: 'PUT',
    url,
    headers: {
      ...ossHeaders,
      'Content-Type': mime,
      Date: date,
      Authorization: `OSS ${creds.access_key_id}:${signature}`,
    },
    data: uploadBody,
    anonymous: true,
    timeout: 120000,
    networkMessage: '附件上传失败',
  }, signal);

  if (typeof res?.status === 'number' && (res.status < 200 || res.status >= 300)) {
    throw new Error(`附件上传失败（HTTP ${res.status}）`);
  }

  let payload = res?.responseText ?? res?.response ?? res?.body ?? '';
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload);
    } catch {
      // Keep raw response string so callers can surface or inspect non-JSON callback outputs.
    }
  }
  const id = String(payload?.id || payload?.data?.attachment_id || payload?.attachment_id || '').trim();
  return { id, payload };
}
