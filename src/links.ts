// Used at both the capture and rendering boundaries. Links are inert until an
// explicit click; resource URLs (images, frames, etc.) are never retained.
export function safeLink(value: string, base?: string): string | null {
  try {
    const url = base ? new URL(value, base) : new URL(value);
    if (!["https:", "http:", "mailto:"].includes(url.protocol) || url.username || url.password) return null;
    return url.href;
  } catch { return null; }
}
