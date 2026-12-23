/**
 * Notices when a link the app just handed to the in-app browser comes
 * straight back to the app.
 *
 * The web QR page (`/qr/<id>`) is a claimed App Link. On some Android phones
 * the browser that serves Custom Tabs passes a claimed link back to the app
 * instead of loading it, so opening the page delivers the same link again at
 * once. Without a check, the app looks the code up (recording a scan), opens
 * the browser, receives the link, and repeats many times a second. A link
 * that returns within the window is a bounce: the caller shows a notice
 * instead of looking it up or opening the browser again.
 *
 * Pure on purpose (no React Native, Expo or `@/` imports) so `node:test` can
 * load it.
 *
 * @see {@link file://./web-handoff-guard.test.ts}
 * @see {@link file://./deep-links.ts} `resolveQrAndNavigate`
 */

/**
 * How long after a hand-off the same link counts as a bounce. A bounce
 * returns within a fraction of a second; a person who closes the page and
 * scans the label again takes longer than this.
 */
export const WEB_HANDOFF_BOUNCE_WINDOW_MS = 5000;

/** Options for {@link createWebHandoffGuard}. */
type WebHandoffGuardOptions = {
  /** Bounce window; defaults to {@link WEB_HANDOFF_BOUNCE_WINDOW_MS}. */
  windowMs?: number;
  /** Clock in milliseconds, injectable for tests. */
  now?: () => number;
};

/** Guard returned by {@link createWebHandoffGuard}. */
export type WebHandoffGuard = {
  /** Records that the link `key` names was just opened in the browser. */
  handOff: (key: string) => void;
  /**
   * True when `key` was handed off within the window. Answers true once per
   * hand-off, so the next deliberate open of the same link goes through.
   */
  bouncedBack: (key: string) => boolean;
  /** Forgets every hand-off (a test starting from a clean state). */
  clear: () => void;
  /** How many hand-offs are remembered. */
  size: () => number;
};

/**
 * Creates a bounce guard. Keep one per kind of link (QR codes share one).
 *
 * @param options - The bounce window and the clock
 * @returns The guard
 */
export function createWebHandoffGuard({
  windowMs = WEB_HANDOFF_BOUNCE_WINDOW_MS,
  now = Date.now,
}: WebHandoffGuardOptions = {}): WebHandoffGuard {
  const handedOffAt = new Map<string, number>();

  return {
    handOff(key) {
      const at = now();
      // A hand-off past the window can no longer bounce: drop it, so the map
      // holds only the last few seconds of hand-offs.
      for (const [held, heldAt] of handedOffAt) {
        if (at - heldAt > windowMs) handedOffAt.delete(held);
      }
      handedOffAt.set(key, at);
    },
    bouncedBack(key) {
      const at = handedOffAt.get(key);
      if (at === undefined) return false;
      handedOffAt.delete(key);
      return now() - at <= windowMs;
    },
    clear() {
      handedOffAt.clear();
    },
    size() {
      return handedOffAt.size;
    },
  };
}
