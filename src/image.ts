// Archived images are bounded, self-contained PNG pixel copies, never URLs or SVG.
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_IMAGE_TOTAL_BYTES = 64 * 1024 * 1024;
export const MAX_IMAGES = 128;
export const MAX_IMAGE_SIDE = 8192;
export const MAX_IMAGE_PIXELS = 16 * 1024 * 1024;
export const MAX_IMAGE_TOTAL_PIXELS = 128 * 1024 * 1024;
export interface ImageAttachment { mime: "image/png"; width: number; height: number; data: string }
const INVALID = "Invalid or unsupported image data.";
function requireImage(value: unknown, message = INVALID): asserts value { if (!value) throw new Error(message); }
export function imageDimensions(width: number, height: number): void {
  requireImage(Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0 &&
    width <= MAX_IMAGE_SIDE && height <= MAX_IMAGE_SIDE && width * height <= MAX_IMAGE_PIXELS,
  "An image exceeds the 8192-pixel side or 16-megapixel limit. Nothing was resized or saved.");
}
const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  let crc = n;
  for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc >>> 0;
});
function crc32(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]!) & 255]!;
  return (crc ^ 0xffffffff) >>> 0;
}
export function validateImage(value: unknown): ImageAttachment {
  requireImage(!!value && typeof value === "object" && !Array.isArray(value));
  const image = value as Record<string, unknown>;
  const keys = ["mime", "width", "height", "data"];
  requireImage(Object.keys(image).length === keys.length && keys.every(key => Object.hasOwn(image, key)));
  requireImage(image.mime === "image/png" && typeof image.width === "number" && typeof image.height === "number");
  imageDimensions(image.width, image.height);
  requireImage(typeof image.data === "string" && image.data.length > 0 && image.data.length <= Math.ceil(MAX_IMAGE_BYTES / 3) * 4,
    "An image exceeds the 8 MiB image limit. Nothing was compressed or saved.");
  requireImage(image.data.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(image.data));
  let binary: string;
  try { binary = atob(image.data); } catch { throw new Error(INVALID); }
  requireImage(binary.length <= MAX_IMAGE_BYTES && btoa(binary) === image.data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  requireImage(bytes.length >= 57 && [137, 80, 78, 71, 13, 10, 26, 10].every((n, i) => bytes[i] === n));
  const view = new DataView(bytes.buffer);
  let offset = 8, chunks = 0, idat = false, ended = false, srgb = false, compressedBytes = 0;
  while (offset < bytes.length) {
    requireImage(++chunks <= 4096 && offset + 12 <= bytes.length);
    const length = view.getUint32(offset), end = offset + 12 + length;
    requireImage(end <= bytes.length);
    const kind = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    requireImage(crc32(bytes, offset + 4, end - 4) === view.getUint32(end - 4));
    if (chunks === 1) {
      requireImage(kind === "IHDR" && length === 13 && view.getUint32(offset + 8) === image.width &&
        view.getUint32(offset + 12) === image.height && bytes[offset + 16] === 8 &&
        (bytes[offset + 17] === 2 || bytes[offset + 17] === 6) && bytes[offset + 18] === 0 &&
        bytes[offset + 19] === 0 && bytes[offset + 20] === 0);
    } else if (kind === "sRGB") {
      requireImage(!srgb && !idat && length === 1 && bytes[offset + 8]! <= 3); srgb = true;
    } else if (kind === "IDAT") { idat = true; compressedBytes += length; }
    else if (kind === "IEND") { requireImage(idat && compressedBytes > 0 && length === 0 && end === bytes.length); ended = true; }
    else throw new Error(INVALID); // No animation, metadata, external resources or unknown chunks.
    offset = end;
  }
  requireImage(ended);
  return { mime: "image/png", width: image.width, height: image.height, data: image.data };
}
// CRC/header validation alone cannot prove that IDAT is a complete PNG. Stream
// inflate with an exact scanline budget before accepting decrypted/imported data.
export async function verifyImages(body: { messages: { attachments?: ImageAttachment[] }[] }): Promise<void> {
  for (const message of body.messages) for (const value of message.attachments ?? []) {
    const image = validateImage(value);
    const binary = atob(image.data), bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    const view = new DataView(bytes.buffer), parts: Uint8Array<ArrayBuffer>[] = [];
    for (let offset = 8; offset < bytes.length;) {
      const length = view.getUint32(offset);
      if (bytes[offset + 4] === 73 && bytes[offset + 5] === 68 && bytes[offset + 6] === 65 && bytes[offset + 7] === 84) parts.push(bytes.slice(offset + 8, offset + 8 + length));
      offset += length + 12;
    }
    const stride = image.width * (bytes[25] === 6 ? 4 : 3) + 1, expected = stride * image.height;
    const reader = new Blob(parts).stream().pipeThrough(new DecompressionStream("deflate")).getReader();
    let count = 0;
    try {
      for (;;) {
        const { value: chunk, done } = await reader.read();
        if (done) break;
        requireImage(count + chunk.length <= expected);
        for (let index = (stride - count % stride) % stride; index < chunk.length; index += stride) requireImage(chunk[index]! <= 4);
        count += chunk.length;
      }
      requireImage(count === expected);
    } catch { throw new Error(INVALID); }
    finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  }
}
export function imageByteLength(image: ImageAttachment): number {
  return image.data.length / 4 * 3 - (image.data.endsWith("==") ? 2 : image.data.endsWith("=") ? 1 : 0);
}
