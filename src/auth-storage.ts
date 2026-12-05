import { AUTH_HEADER_KEY, STORAGE_KEY, authHeader } from "./schema";
import type { VaultStorage } from "./store";

/** No keys/plaintext. Call header through createVaultStore's commit queue. */
export function createAuthStorage(io: {
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(values: Record<string, unknown>): Promise<void>;
}) {
  let changedHeader: ReturnType<typeof authHeader> | null | undefined;
  const storage: VaultStorage = {
    async header() {
      if (changedHeader !== undefined) {
        const header = changedHeader;
        await io.set({ [AUTH_HEADER_KEY]: header });
        if (changedHeader === header) changedHeader = undefined;
        return header;
      }
      const stored = await io.get([AUTH_HEADER_KEY]);
      if (Object.hasOwn(stored, AUTH_HEADER_KEY)) {
        return stored[AUTH_HEADER_KEY] === null ? null : authHeader(stored[AUTH_HEADER_KEY]);
      }
      // Approved one-time old-layout bootstrap: Chrome cannot project nested
      // properties. Do NOT inspect records, serialize, or validate the vault.
      const legacy = (await io.get([STORAGE_KEY]))[STORAGE_KEY];
      const header = legacy == null ? null : authHeader(legacy);
      if (header !== null) await io.set({ [AUTH_HEADER_KEY]: header });
      return header;
    },
    async read() { return (await io.get([STORAGE_KEY]))[STORAGE_KEY] ?? null; },
    async write(vault) {
      // One storage operation, one revision, never a header-only commit.
      await io.set({ [STORAGE_KEY]: vault, [AUTH_HEADER_KEY]: authHeader(vault) });
    },
  };
  return { ...storage,
    changed(changes: Record<string, { newValue?: unknown }>) {
      if (!changes[STORAGE_KEY]) return false;
      // Compatibility with an already-open old-version view or a recovery
      // import. The event already carries the object: project only its header.
      if (changes[AUTH_HEADER_KEY]) { changedHeader = undefined; return false; }
      const value = changes[STORAGE_KEY].newValue;
      changedHeader = value == null ? null : authHeader(value);
      return true;
    },
  };
}
