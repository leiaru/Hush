import { validateVault, authHeader } from "./schema";
import type { Vault, AuthHeader } from "./schema";

export interface VaultStorage { read(): Promise<unknown | null>; write(vault: Vault): Promise<void>; header?(): Promise<AuthHeader | null> }

// Serialize across all popups/tabs in the service worker. Compare revisions to
// reject stale writes instead of silently losing another window's saved chat.
export function createVaultStore(storage: VaultStorage) {
  let queue: Promise<unknown> = Promise.resolve();
  return {
    header(): Promise<AuthHeader | null> {
      // Bootstrap and commits use the SAME queue, so a late bootstrap cannot
      // overwrite the header of a newly committed/replaced vault.
      const operation = queue.then(async () => {
        if (storage.header) return storage.header();
        const value = await storage.read();
        return value == null ? null : authHeader(value);
      });
      queue = operation.catch(() => undefined);
      return operation;
    },
    async read(): Promise<Vault | null> {
      const value = await storage.read();
      return value == null ? null : validateVault(value);
    },
    commit(input: unknown, expectedRevision: string | null, canCommit: () => boolean = () => true): Promise<Vault> {
      const operation = queue.then(async () => {
        if (!canCommit()) throw new Error("Local vault operation cancelled.");
        const vault = validateVault(input);
        const current = await storage.read();
        const currentVault = current == null ? null : validateVault(current);
        const revision = currentVault?.revision ?? null;
        if (currentVault?.version === 2 && vault.version === 1) throw new Error("An encrypted-title vault cannot be replaced with the older plaintext-title format. Restore through Hush to upgrade it first.");
        if (revision !== expectedRevision) throw new Error("The vault changed in another window. Reopen this panel and unlock again before saving.");
        if (vault.revision === revision) throw new Error("A vault update needs a fresh revision.");
        if (!canCommit()) throw new Error("Local vault operation cancelled.");
        await storage.write(vault);
        return vault;
      });
      queue = operation.catch(() => undefined);
      return operation;
    },
  };
}
