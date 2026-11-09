export const SESSION_MINUTES = [5, 30, 60] as const;
export type SessionMinutes = typeof SESSION_MINUTES[number];
export function sessionMinutes(value: unknown): SessionMinutes {
  if (value !== 5 && value !== 30 && value !== 60) throw new Error("Choose a session length of 5, 30 or 60 minutes.");
  return value;
}
/** Per-document, memory-only, fixed from successful authentication. No renewal.
 * Wall time catches sleep; monotonic time resists wall-clock rollback. Observed
 * backward wall-clock movement fails closed instead of extending a session. */
export function createUnlockSession(wall = () => Date.now(), monotonic = () => performance.now()) {
  let expires = 0, monoExpires = 0, lastWall = 0, active = false;
  const clear = () => { active = false; expires = monoExpires = lastWall = 0; };
  function remaining(): number {
    if (!active) return 0;
    const now = wall(), mono = monotonic();
    const left = Math.min(expires - now, monoExpires - mono);
    if (!Number.isFinite(left) || now < lastWall || left <= 0) { clear(); return 0; }
    lastWall = now; return left;
  }
  return {
    start(minutes: SessionMinutes): void {
      const duration = sessionMinutes(minutes) * 60_000;
      lastWall = wall(); expires = lastWall + duration; monoExpires = monotonic() + duration; active = true;
    },
    remaining, clear,
    valid: () => remaining() > 0,
    deadline: () => active ? expires : null,
  };
}
