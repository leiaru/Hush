import { deflateSync } from "node:zlib";
import type { ImageAttachment } from "../../src/image";

export function pngChunk(kind: string, data: Uint8Array): Buffer {
  const buffer = Buffer.alloc(data.length + 12);
  buffer.writeUInt32BE(data.length); buffer.write(kind, 4); buffer.set(data, 8);
  let crc = 0xffffffff;
  for (const byte of buffer.subarray(4, -4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  buffer.writeUInt32BE((crc ^ 0xffffffff) >>> 0, buffer.length - 4);
  return buffer;
}
// A valid, metadata-free PNG of exactly 8 MiB. Stored DEFLATE blocks and split
// consecutive IDAT chunks control size without padding or invalid pixel data.
export function exactEightMiBImage(): ImageAttachment {
  const width = 1069, height = 1961, raw = Buffer.alloc((width * 4 + 1) * height);
  const parts: Buffer[] = [Buffer.from([0x78, 0x01])];
  for (let start = 0; start < raw.length; start += 65535) {
    const length = Math.min(65535, raw.length - start), header = Buffer.alloc(5);
    header[0] = start + length === raw.length ? 1 : 0;
    header.writeUInt16LE(length, 1); header.writeUInt16LE(length ^ 0xffff, 3);
    parts.push(header, raw.subarray(start, start + length));
  }
  const adler = Buffer.alloc(4); adler.writeUInt32BE(((raw.length % 65521) * 65536 + 1) >>> 0); parts.push(adler);
  const compressed = Buffer.concat(parts), header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6;
  const chunks = Array.from({ length: 59 }, (_, index) => pngChunk("IDAT", compressed.subarray(index, index + 1)));
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk("IHDR", header),
    ...chunks, pngChunk("IDAT", compressed.subarray(59)), pngChunk("IEND", Buffer.alloc(0))]);
  if (png.length !== 8 * 1024 * 1024) throw new Error("Synthetic PNG size mismatch.");
  return { mime: "image/png", width, height, data: png.toString("base64") };
}

export function syntheticImage(width = 16, height = 12, options: { noise?: boolean; raw?: Uint8Array; extra?: Buffer } = {}): ImageAttachment {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6;
  const raw = options.raw ?? Buffer.alloc((width * 4 + 1) * height);
  if (!options.raw) {
    let seed = 123456789;
    for (let y = 0; y < height; y++) for (let x = 0; x < width * 4; x++) {
      seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
      raw[y * (width * 4 + 1) + x + 1] = options.noise ? seed & 255 : x % 4 === 3 ? 255 : y < height / 2 ? 64 : 192;
    }
  }
  return { mime: "image/png", width, height, data: Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk("IHDR", header),
    ...(options.extra ? [options.extra] : []), pngChunk("IDAT", deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0)),
  ]).toString("base64") };
}
