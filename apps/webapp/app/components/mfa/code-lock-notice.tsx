/**
 * Code lock notice
 *
 * The message shown in a two-factor settings form while code entry is locked
 * after too many wrong codes. The lock end comes from the Security action's
 * `lockedUntil`.
 *
 * @see {@link file://./../../modules/auth/mfa/attempts.server.ts}
 */
import { DateS } from "~/components/shared/date";
import { useCodeEntryLocked } from "./use-code-entry-locked";

/**
 * Tells the user when they can enter a code again. Renders nothing when no
 * lock is in force.
 *
 * @param props.lockedUntil - The end of the lock (ISO 8601), if any
 */
export function CodeLockNotice({
  lockedUntil,
}: {
  lockedUntil: string | null | undefined;
}) {
  const isLocked = useCodeEntryLocked(lockedUntil);
  if (!lockedUntil || !isLocked) return null;

  return (
    <p role="alert" className="text-sm text-error-600">
      Too many wrong codes. Try again at <DateS date={lockedUntil} onlyTime />.
    </p>
  );
}
