/** One attempt per opening, never a focus/expiry/revocation renewal loop.
 * Background handoff destinations wait until visible and focused. Consuming
 * even an ineligible opening prevents later enrollment changes from prompting. */
export function createOpeningAuthentication(start: () => void) {
  let pending = true;
  return {
    cancel() { pending = false; },
    consider(state: { ready: boolean; visible: boolean; focused: boolean; eligible: boolean; busy: boolean }) {
      if (!pending || !state.ready || !state.visible || !state.focused) return;
      pending = false;
      if (state.eligible && !state.busy) start();
    },
  };
}
