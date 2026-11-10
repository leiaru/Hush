import { bytesToBase64 } from "./schema";
import { imageDimensions, MAX_IMAGE_BYTES, validateImage } from "./image";
import type { ImageAttachment } from "./image";

// Uses already-decoded page pixels. Never fetches the source, opens a provider
// viewer, changes the image dimensions or claims to recover the original file.
export async function copyImage(image: HTMLImageElement, signal: AbortSignal, check: () => void): Promise<ImageAttachment> {
  check();
  if (!image.isConnected || !image.complete || !image.naturalWidth || !image.naturalHeight) {
    throw new Error("An attached image is not fully loaded. Wait for it to load, then capture again. No snapshot was saved.");
  }
  const width = image.naturalWidth, height = image.naturalHeight, source = image.currentSrc;
  imageDimensions(width, height);
  const canvas = image.ownerDocument.createElement("canvas");
  canvas.width = width; canvas.height = height;
  try {
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Unavailable canvas");
    context.drawImage(image, 0, 0);
    const blob = await new Promise<Blob>((resolve, reject) => {
      const finish = (value?: Blob | null, error?: Error) => {
        clearTimeout(timer); signal.removeEventListener("abort", abort);
        if (error) reject(error); else if (value) resolve(value); else reject(new Error("Unreadable image"));
      };
      const abort = () => finish(null, new Error("Capture cancelled. Nothing was saved."));
      const timer = setTimeout(() => finish(null, new Error("Image encoding timed out")), 10_000);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) { abort(); return; }
      try { canvas.toBlob(blob => finish(blob), "image/png"); } catch { finish(null, new Error("Unreadable image")); }
    });
    check();
    if (blob.size > MAX_IMAGE_BYTES) throw new Error("An image exceeds the 8 MiB image limit. Nothing was compressed or saved.");
    const data = bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
    check();
    if (!image.isConnected || !image.complete || image.currentSrc !== source || image.naturalWidth !== width || image.naturalHeight !== height) {
      throw new Error("An image changed during capture. No snapshot was saved.");
    }
    return validateImage({ mime: "image/png", width, height, data });
  } catch (error) {
    check(); // Preserve cancellation/navigation/mode errors rather than reporting a pixel error.
    if (error instanceof Error && /limit|changed during capture|exceeds/.test(error.message)) throw error;
    throw new Error("Hush could not copy an attached image's pixels. It may be unreadable or protected by the page. No snapshot was saved; the image was not omitted.");
  } finally { canvas.width = 0; canvas.height = 0; }
}
