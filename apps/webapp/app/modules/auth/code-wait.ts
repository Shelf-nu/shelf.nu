/**
 * Words for how long someone waits before asking for another emailed code.
 *
 * Pure, so routes and their tests share the real wording.
 *
 * @see {@link file://./confirmation-code.server.ts}
 */

/**
 * A wait in words for a message: seconds under two minutes, else whole
 * minutes rounded up.
 *
 * @param seconds - The wait `issueConfirmationCode` reported
 * @returns Such as "40 seconds" or "14 minutes"
 */
export function formatCodeWait(seconds: number) {
  return seconds < 120
    ? `${seconds} seconds`
    : `${Math.ceil(seconds / 60)} minutes`;
}
