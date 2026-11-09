export interface PopupTransport {
  open(): Promise<void>;
  repair(tabId: number): Promise<boolean>;
}

// Browser API success alone is not proof that a vault UI loaded. This short-lived
// confirmation carries only a tab ID; it never retains vault data or unlock keys.
export function createPopupLauncher(transport: PopupTransport, timeoutMs = 8000) {
  const pending = new Map<number, { task: Promise<void>; confirm(): void }>();
  function open(tabId: number): Promise<void> {
    const existing = pending.get(tabId);
    if (existing) return existing.task;
    if (!Number.isSafeInteger(tabId) || tabId < 0) return Promise.reject(new Error("Invalid source tab."));
    let confirm!: () => void;
    let confirmed = false; let done = false;
    const loaded = new Promise<void>(resolve => { confirm = () => { confirmed = true; resolve(); }; });
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("The browser did not confirm that Hush opened. Try the popup again, or choose Open archive tab below. Your chat has not been refreshed or saved.")), timeoutMs);
    });
    // Dispatch in the click-message handler before any storage, tab-query or
    // action-configuration awaits. Use the already-focused window, not a windowId
    // supplied by a Chromium fork's tab/window mapping.
    let first: Promise<void>;
    try { first = Promise.resolve(transport.open()); } catch (error) { first = Promise.reject(error); }
    const attempt = (async () => {
      try { await first; }
      catch (firstError) {
        if (done || confirmed) return;
        if (!await transport.repair(tabId)) throw new Error("Hush could not prepare its toolbar popup for this tab. Your chat has not been changed.");
        if (done || confirmed) return;
        try { await transport.open(); }
        catch (error) {
          const detail = error instanceof Error ? error.message : String(error ?? firstError);
          throw new Error(`The browser refused to open Hush’s toolbar popup: ${detail.slice(0, 400)}. Try again, or choose Open archive tab below.`);
        }
      }
      await loaded;
    })();
    const task = Promise.race([loaded, attempt, deadline]).finally(() => {
      done = true; clearTimeout(timer);
      if (pending.get(tabId)?.task === task) pending.delete(tabId);
    });
    pending.set(tabId, { task, confirm });
    return task;
  }
  return { open, opened(tabId: number): void { pending.get(tabId)?.confirm(); } };
}
