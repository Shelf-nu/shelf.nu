/**
 * Browser Storage
 *
 * Reads and writes `localStorage` for small client-side preferences (a
 * collapsed card, a scanner mode). Storage can be missing (server render) or
 * throw (private windows, blocked site data, a full quota), and a preference is
 * a convenience, so every failure reads as "not set" and every failed write is
 * ignored. Callers keep their in-memory state either way.
 *
 * @see {@link file://./../components/layout/asset-import-card.tsx}
 * @see {@link file://./../components/scanner/code-scanner.tsx}
 */

/**
 * Reads a `localStorage` value.
 *
 * @param key - Storage key
 * @returns The stored string, or `null` when it is not set or storage is
 *   unavailable
 */
export function readStorage(key: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

/**
 * Writes a `localStorage` value, ignoring storage failures.
 *
 * @param key - Storage key
 * @param value - Value to store, or `null` to remove the key
 */
export function writeStorage(key: string, value: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Storage is a convenience: the caller's in-memory state still applies.
  }
}
