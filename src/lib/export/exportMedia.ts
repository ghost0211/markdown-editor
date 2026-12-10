import { bytesToBase64, MAX_EMBED_IMAGE_BYTES, mimeTypeForPath, toDataUrl } from '@/lib/export/embedImages';
import { parseSvgDimensions, renderSvgToPngBytes } from '@/lib/export/mermaidExporter';
import { fetchXmdImage, isTauri, readBinaryFile } from '@/lib/native';
import { resolveLocalImagePath } from '@/lib/previewImages';

export type DocxImageType = 'png' | 'jpg' | 'gif' | 'bmp';

export interface LoadedExportImage {
  bytes: Uint8Array;
  mediaType: string;
  width: number;
  height: number;
}

export interface DocxPreparedImage {
  bytes: Uint8Array;
  type: DocxImageType;
  width: number;
  height: number;
}

const MAX_EXPORT_IMAGE_BYTES = Math.max(MAX_EMBED_IMAGE_BYTES, 16 * 1024 * 1024);

export const SAFE_RASTER_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

/**
 * Strips potentially dangerous scripting constructs from SVG markup while
 * keeping visual elements, gradients, markers, and `<style>` layout rules
 * intact (used for Mermaid diagrams and embedded SVG images).
 */
export function sanitizeSvgMarkup(rawSvg: string): string {
  if (!rawSvg) return '';
  let svg = rawSvg.trim();

  // Remove executable / active container elements and their bodies.
  svg = svg.replace(
    /<(script|iframe|object|embed|applet|form|audio|video|meta|base)\b[^>]*>[\s\S]*?<\/\1>/gi,
    ''
  );
  svg = svg.replace(
    /<(script|iframe|object|embed|applet|form|audio|video|meta|base)\b[^>]*\/?>/gi,
    ''
  );

  // Strip inline DOM event handlers (onload, onclick, onerror, etc.).
  svg = svg.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');

  // Neutralize dangerous URI schemes in href / xlink:href / src attributes.
  svg = svg.replace(
    /\s+((?:xlink:)?href|src)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
    (match, attr: string, dq?: string, sq?: string) => {
      const val = (dq ?? sq ?? '').trim();
      if (!val) return match;
      // Allow internal fragment refs (#arrow, #clip-1) and safe raster data URLs.
      if (val.startsWith('#') || isSafeRasterDataImageUrl(val)) {
        return match;
      }
      // Block javascript:, vbscript:, data:text/html, file:, and external fetches.
      // eslint-disable-next-line no-control-regex
      if (/^(?:javascript|vbscript|data|file):/i.test(val.replace(/[\u0000-\u0020]+/g, ''))) {
        return '';
      }
      if (/^https?:/i.test(val)) {
        return ` ${attr}="${val.replace(/"/g, '&quot;')}"`;
      }
      return '';
    }
  );

  // Scrub dangerous CSS directives inside inline styles or <style> blocks.
  svg = svg.replace(/expression\s*\(/gi, 'blocked(');
  svg = svg.replace(/javascript\s*:/gi, 'blocked:');
  svg = svg.replace(/@import\b[^;]*;?/gi, '');

  return svg;
}

function stripFragment(url: string): string {
  const hash = url.indexOf('#');
  return hash === -1 ? url : url.slice(0, hash);
}

/**
 * Checks whether a URL is a safe raster image `data:` URL (no HTML/script/SVG payloads).
 */
export function isSafeRasterDataImageUrl(url?: string | null): boolean {
  if (!url || typeof url !== 'string') return false;
  const clean = stripFragment(url.trim());
  const match = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)(?:;charset=[^;,]*)?;base64,([a-z0-9+/=\s]+)$/i.exec(clean);
  if (!match) return false;
  const mime = match[1].toLowerCase();
  return SAFE_RASTER_IMAGE_MIMES.has(mime);
}

/**
 * Checks whether a URL is a `data:image/svg+xml` URL.
 */
export function isSvgDataImageUrl(url?: string | null): boolean {
  if (!url || typeof url !== 'string') return false;
  return /^data:image\/svg\+xml(?:;[^,]*)?,/i.test(stripFragment(url.trim()));
}

/**
 * Decodes a `data:` image URL into raw bytes and normalized MIME type.
 * Returns null if invalid, oversized, or not an image MIME type.
 */
export function decodeImageDataUrl(url: string): { bytes: Uint8Array; mediaType: string } | null {
  const clean = stripFragment(url.trim());
  const match = /^data:([^,]*),(.*)$/is.exec(clean);
  if (!match) return null;

  const header = match[1];
  const payload = match[2];
  const mediaType = header.split(';')[0].trim().toLowerCase();
  if (!mediaType.startsWith('image/')) return null;

  const isBase64 = /;base64$/i.test(header) || /;base64;/i.test(header);
  try {
    if (isBase64) {
      const encoded = payload.includes('%')
        ? decodeURIComponent(payload).replace(/\s/g, '')
        : payload.replace(/\s/g, '');
      if (encoded.length > Math.ceil(MAX_EXPORT_IMAGE_BYTES / 3) * 4) return null;
      const binary = atob(encoded);
      if (binary.length === 0 || binary.length > MAX_EXPORT_IMAGE_BYTES) return null;
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return { bytes, mediaType: normalizeMime(mediaType) };
    }

    // URL-encoded text payload (primarily SVG data URLs).
    if (mediaType !== 'image/svg+xml') return null;
    const decoded = decodeURIComponent(payload);
    const bytes = new TextEncoder().encode(decoded);
    if (bytes.length === 0 || bytes.length > MAX_EXPORT_IMAGE_BYTES) return null;
    return { bytes, mediaType };
  } catch {
    return null;
  }
}

/**
 * Validates and sanitizes an incoming `data:` image URL for HTML/PDF output.
 * - Safe raster images pass through cleanly.
 * - SVG data URLs are decoded, sanitized against scripts/event handlers, and re-encoded.
 * - Everything else (e.g. `data:text/html`) returns null so it is stripped.
 */
export function sanitizeDataImageUrl(url?: string | null): string | null {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (isSafeRasterDataImageUrl(trimmed)) {
    return trimmed;
  }
  if (isSvgDataImageUrl(trimmed)) {
    const decoded = decodeImageDataUrl(trimmed);
    if (!decoded) return null;
    const rawText = new TextDecoder('utf-8', { fatal: false }).decode(decoded.bytes);
    const safeSvg = sanitizeSvgMarkup(rawText);
    if (!/<svg\b/i.test(safeSvg)) return null;
    const safeBytes = new TextEncoder().encode(safeSvg);
    return toDataUrl(safeBytes, 'image/svg+xml');
  }
  return null;
}

function normalizeMime(mime: string): string {
  const clean = mime.split(';')[0].trim().toLowerCase();
  if (clean === 'image/jpg') return 'image/jpeg';
  return clean;
}

/**
 * Detects image MIME type from magic bytes with fallback to declared/path MIME.
 */
export function sniffImageMime(bytes: Uint8Array, fallback?: string): string {
  if (bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 6 &&
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image/gif';
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return 'image/bmp';
  }
  if (bytes.length >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'image/webp';
  }
  if (bytes.length >= 12 &&
    bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
  }

  // Check for SVG XML header in the first 512 bytes.
  const head = new TextDecoder('utf-8', { fatal: false })
    .decode(bytes.subarray(0, Math.min(bytes.length, 512)))
    .replace(/^\uFEFF/, '')
    .trimStart();
  if (/^(?:<\?xml[\s\S]*?\?>\s*)?(?:<!DOCTYPE[\s\S]*?>\s*)?<svg\b/i.test(head)) {
    return 'image/svg+xml';
  }

  return fallback ? normalizeMime(fallback) : 'application/octet-stream';
}

function probePngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return width > 0 && height > 0 ? { width, height } : null;
}

function probeGifDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 10) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint16(6, true);
  const height = view.getUint16(8, true);
  return width > 0 && height > 0 ? { width, height } : null;
}

function probeBmpDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 26) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = Math.abs(view.getInt32(18, true));
  const height = Math.abs(view.getInt32(22, true));
  return width > 0 && height > 0 ? { width, height } : null;
}

function probeJpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset + 4 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++];
    // Standalone markers without length
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (offset + 2 > bytes.length) break;
    const segmentLength = view.getUint16(offset, false);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) break;

    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && offset + 7 < bytes.length) {
      const height = view.getUint16(offset + 3, false);
      const width = view.getUint16(offset + 5, false);
      if (width > 0 && height > 0) return { width, height };
    }
    offset += segmentLength;
  }
  return null;
}

function probeWebpDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 30) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  if (chunk === 'VP8X' && bytes.length >= 30) {
    const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
    const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === 'VP8 ' && bytes.length >= 30) {
    const width = view.getUint16(26, true) & 0x3fff;
    const height = view.getUint16(28, true) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
    const bits = view.getUint32(21, true);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >>> 14) & 0x3fff) + 1;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

/**
 * Extracts intrinsic pixel dimensions from image bytes without requiring DOM APIs.
 */
export function probeImageDimensions(
  bytes: Uint8Array,
  mediaType?: string
): { width: number; height: number } | null {
  const mime = sniffImageMime(bytes, mediaType);
  switch (mime) {
    case 'image/png':
      return probePngDimensions(bytes);
    case 'image/jpeg':
      return probeJpegDimensions(bytes);
    case 'image/gif':
      return probeGifDimensions(bytes);
    case 'image/bmp':
      return probeBmpDimensions(bytes);
    case 'image/webp':
      return probeWebpDimensions(bytes);
    case 'image/svg+xml': {
      const svgText = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      return parseSvgDimensions(svgText);
    }
    default:
      return null;
  }
}

/**
 * Scales an image proportionally to fit inside `(maxWidth, maxHeight)` without
 * upscaling smaller images.
 */
export function fitDimensionsToBox(
  width: number,
  height: number,
  maxWidth: number,
  maxHeight: number,
  requestedWidth?: number
): { width: number; height: number } {
  const safeW = Number.isFinite(width) && width > 0 ? width : 400;
  const safeH = Number.isFinite(height) && height > 0 ? height : 300;
  let targetW = requestedWidth && requestedWidth > 0 ? Math.min(requestedWidth, maxWidth) : safeW;
  let targetH = Math.round((safeH * targetW) / safeW);

  if (targetW > maxWidth) {
    const scale = maxWidth / targetW;
    targetW = maxWidth;
    targetH = Math.round(targetH * scale);
  }
  if (targetH > maxHeight) {
    const scale = maxHeight / targetH;
    targetH = maxHeight;
    targetW = Math.round(targetW * scale);
  }

  return {
    width: Math.max(1, Math.round(targetW)),
    height: Math.max(1, Math.round(targetH)),
  };
}

/**
 * Converts raster bytes (e.g. WebP / AVIF) to PNG in browser/WebView environments
 * using HTMLImageElement + Canvas so OOXML Word documents can embed them universally.
 */
export async function rasterBytesToPng(
  bytes: Uint8Array,
  mediaType: string
): Promise<{ bytes: Uint8Array; width: number; height: number } | null> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return null;
  }
  const dataUrl = `data:${mediaType};base64,${bytesToBase64(bytes)}`;
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('Failed to decode image for PNG conversion'));
    el.src = dataUrl;
  });

  const width = Math.max(1, img.naturalWidth || img.width || 400);
  const height = Math.max(1, img.naturalHeight || img.height || 300);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.drawImage(img, 0, 0, width, height);
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((res) => (res ? resolve(res) : reject(new Error('PNG encode failed'))), 'image/png');
  });
  return {
    bytes: new Uint8Array(await blob.arrayBuffer()),
    width,
    height,
  };
}

/**
 * Prepares any loaded image into a universally supported DOCX image format
 * (`png`, `jpg`, `gif`, or `bmp`). SVG and WebP/AVIF are rasterized to PNG when
 * canvas APIs are available.
 */
export async function prepareImageForDocx(
  image: LoadedExportImage,
  options: { backgroundColor?: string } = {}
): Promise<DocxPreparedImage | null> {
  const mime = sniffImageMime(image.bytes, image.mediaType);

  if (mime === 'image/png') {
    return { bytes: image.bytes, type: 'png', width: image.width, height: image.height };
  }
  if (mime === 'image/jpeg') {
    return { bytes: image.bytes, type: 'jpg', width: image.width, height: image.height };
  }
  if (mime === 'image/gif') {
    return { bytes: image.bytes, type: 'gif', width: image.width, height: image.height };
  }
  if (mime === 'image/bmp') {
    return { bytes: image.bytes, type: 'bmp', width: image.width, height: image.height };
  }

  if (mime === 'image/svg+xml') {
    if (typeof document === 'undefined' || typeof Image === 'undefined') return null;
    try {
      const rawSvg = new TextDecoder('utf-8', { fatal: false }).decode(image.bytes);
      const safeSvg = sanitizeSvgMarkup(rawSvg);
      const dims = parseSvgDimensions(safeSvg);
      const maxEdge = Math.max(dims.width, dims.height, 1);
      const scale = Math.min(2.5, Math.max(1, 2400 / maxEdge));
      const pngBytes = await renderSvgToPngBytes(safeSvg, {
        scale,
        backgroundColor: options.backgroundColor ?? '#ffffff',
      });
      return { bytes: pngBytes, type: 'png', width: dims.width, height: dims.height };
    } catch {
      return null;
    }
  }

  // WebP, AVIF, ICO, etc. -> convert via canvas to PNG.
  try {
    const converted = await rasterBytesToPng(image.bytes, mime);
    if (!converted) return null;
    return {
      bytes: converted.bytes,
      type: 'png',
      width: converted.width,
      height: converted.height,
    };
  } catch {
    return null;
  }
}

export interface LoadImageForExportOptions {
  sourceFilePath?: string | null;
  /** Whether to fetch remote http(s) images (defaults to true in desktop/browser). */
  allowRemote?: boolean;
}

/**
 * Resolves and loads an image from:
 * 1. Embedded `data:image/...` URLs (including unpacked `.xmd` images)
 * 2. Local filesystem paths relative to `sourceFilePath` (Tauri desktop)
 * 3. Remote `http://` / `https://` URLs (via Tauri `fetchXmdImage` or browser `fetch`)
 */
export async function loadImageForExport(
  src: string,
  options: LoadImageForExportOptions = {}
): Promise<LoadedExportImage | null> {
  const trimmed = typeof src === 'string' ? src.trim() : '';
  if (!trimmed || trimmed.startsWith('#')) return null;

  let bytes: Uint8Array | null = null;
  let declaredMime = '';

  if (/^data:/i.test(trimmed)) {
    const decoded = decodeImageDataUrl(trimmed);
    if (!decoded) return null;
    bytes = decoded.bytes;
    declaredMime = decoded.mediaType;
  } else if (/^https?:\/\//i.test(trimmed)) {
    if (options.allowRemote === false) return null;
    try {
      const fetched = await fetchXmdImage(trimmed);
      if (fetched.data.length === 0 || fetched.data.length > MAX_EXPORT_IMAGE_BYTES) return null;
      bytes = fetched.data;
      declaredMime = fetched.contentType || mimeTypeForPath(trimmed);
    } catch {
      return null;
    }
  } else if (!/^(?:blob:|javascript:|vbscript:|mailto:)/i.test(trimmed)) {
    // Local file path relative to sourceFilePath or absolute path (desktop only).
    if (!isTauri()) return null;
    const localPath = resolveLocalImagePath(trimmed, options.sourceFilePath);
    if (!localPath) return null;
    try {
      const raw = await readBinaryFile(localPath);
      if (raw.length === 0 || raw.length > MAX_EXPORT_IMAGE_BYTES) return null;
      bytes = raw;
      declaredMime = mimeTypeForPath(localPath);
    } catch {
      return null;
    }
  }

  if (!bytes || bytes.length === 0) return null;

  const mediaType = sniffImageMime(bytes, declaredMime);
  if (!mediaType.startsWith('image/')) return null;

  // Sanitize SVG bytes immediately.
  if (mediaType === 'image/svg+xml') {
    const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    const safeSvg = sanitizeSvgMarkup(text);
    if (!/<svg\b/i.test(safeSvg)) return null;
    bytes = new TextEncoder().encode(safeSvg);
  }

  let dims = probeImageDimensions(bytes, mediaType);
  if (!dims && typeof document !== 'undefined' && typeof Image !== 'undefined') {
    try {
      const dataUrl = `data:${mediaType};base64,${bytesToBase64(bytes)}`;
      dims = await new Promise<{ width: number; height: number }>((resolve, reject) => {
        const img = new Image();
        img.onload = () =>
          resolve({
            width: Math.max(1, img.naturalWidth || img.width || 400),
            height: Math.max(1, img.naturalHeight || img.height || 300),
          });
        img.onerror = () => reject(new Error('Image probe failed'));
        img.src = dataUrl;
      });
    } catch {
      dims = null;
    }
  }

  return {
    bytes,
    mediaType,
    width: dims?.width ?? 600,
    height: dims?.height ?? 400,
  };
}
