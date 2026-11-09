export type Provider = "chatgpt" | "claude" | "gemini";
export type ChatMode = "temporary" | "regular" | "unknown";

// Exact HTTPS origins only. No provider-wide or Google-wide wildcards.
export const HOSTS: Readonly<Record<string, Provider>> = Object.freeze({
  "chatgpt.com": "chatgpt",
  "chat.openai.com": "chatgpt",
  "claude.ai": "claude",
  "gemini.google.com": "gemini",
});
export const SITE_MATCHES = Object.keys(HOSTS).map(host => `https://${host}/*`);

export function providerForUrl(input: string): Provider | null {
  try {
    const url = new URL(input);
    if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
    return Object.hasOwn(HOSTS, url.hostname) ? HOSTS[url.hostname]! : null;
  } catch { return null; }
}

export const providerName = (provider: Provider): string => ({ chatgpt: "ChatGPT", claude: "Claude", gemini: "Gemini" })[provider];
