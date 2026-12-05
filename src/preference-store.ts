import { SETTINGS_KEY, PASSKEY_KEY, validateSettings, validatePasskeyEnrollment } from "./settings";
import { sessionMinutes } from "./session";
import { vaultIdentity } from "./crypto";
import type { AuthHeader } from "./schema";

export function createPreferenceStore(io: { read(): Promise<Record<string, unknown>>; write(value: Record<string, unknown>): Promise<void>; vault(): Promise<AuthHeader | null> }) {
  let queue: Promise<unknown> = Promise.resolve();
  function transact<T>(work: () => Promise<T>): Promise<T> {
    const result = queue.then(work); queue = result.catch(() => undefined); return result;
  }
  return {
    read: () => transact(async () => {
      const value = await io.read();
      return { settings: validateSettings(value[SETTINGS_KEY]), enrollment: validatePasskeyEnrollment(value[PASSKEY_KEY]) };
    }),
    duration: (minutes: unknown) => transact(async () => {
      const settings = { version: 1 as const, sessionMinutes: sessionMinutes(minutes) };
      await io.write({ [SETTINGS_KEY]: settings }); return settings;
    }),
    enrollment: (value: unknown, expected: unknown, expectedVault: unknown, expectedCheck: unknown) => transact(async () => {
      const enrollment = validatePasskeyEnrollment(value);
      const stored = await io.read();
      // Invalid optional setup must not permanently prevent passphrase-led repair.
      let previous = null;
      try { previous = validatePasskeyEnrollment(stored[PASSKEY_KEY]); } catch { /* Not usable for unlocking. */ }
      if ((previous?.enrollmentId ?? null) !== expected) throw new Error("Touch ID settings changed in another Hush view. Reopen Settings and try again.");
      // A configuration for another vault can never unlock the current one.
      // Normal record revisions do not invalidate a vault-bound enrollment.
      const vault = await io.vault();
      if (!vault || await vaultIdentity(vault) !== expectedVault || JSON.stringify(vault.check) !== JSON.stringify(expectedCheck) || (enrollment && enrollment.vaultId !== expectedVault)) throw new Error("The vault changed. Unlock it again before changing Touch ID settings.");
      await io.write({ [PASSKEY_KEY]: enrollment }); return enrollment;
    }),
  };
}
