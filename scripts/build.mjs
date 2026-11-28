import { build } from "esbuild";
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

const root = fileURLToPath(new URL("..", import.meta.url));
const dist = join(root, "dist");
await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await cp(join(root, "public"), dist, { recursive: true });
for (const file of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) await cp(join(root, file), join(dist, file));
await Promise.all(["background", "content", "vault"].map(name => build({
  entryPoints: [join(root, "src", `${name}.ts`)],
  outfile: join(dist, `${name}.js`),
  bundle: true, format: name === "content" ? "iife" : "esm",
  target: "chrome127", minify: false, sourcemap: false, legalComments: "eof",
  banner: { js: "/*! Hush: bundled and transformed with esbuild. See LICENSE and THIRD_PARTY_NOTICES.md. */" },
})));

// Generate small local PNG icons without a graphics library or downloaded asset.
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const payload = Buffer.concat([Buffer.from(type), data]);
  const size = Buffer.alloc(4); size.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(payload));
  return Buffer.concat([size, payload, crc]);
}
function icon(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const nx = (x + .5) / size; const ny = (y + .5) / size;
    const corner = Math.hypot(Math.max(.22 - nx, 0, nx - .78), Math.max(.22 - ny, 0, ny - .78)) <= .19;
    const shackle = nx >= .32 && nx <= .68 && ny >= .23 && ny < .5 && (nx <= .38 || nx >= .62 || ny <= .29);
    const body = nx >= .26 && nx <= .74 && ny >= .46 && ny <= .79;
    const hole = nx >= .47 && nx <= .53 && ny >= .56 && ny <= .68;
    const color = (shackle || body) && !hole ? [231, 242, 217] : [33, 77, 62];
    const index = y * (size * 4 + 1) + 1 + x * 4;
    raw.set([...color, corner ? 255 : 0], index);
  }
  const header = Buffer.alloc(13); header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
await mkdir(join(dist, "icons"), { recursive: true });
for (const size of [16, 32, 48, 128]) await writeFile(join(dist, "icons", `${size}.png`), icon(size));
console.log(`Built unpacked extension: ${dist}`);
