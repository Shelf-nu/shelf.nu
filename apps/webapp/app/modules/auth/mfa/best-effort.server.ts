/**
 * Best-effort steps of the two-factor flows.
 *
 * Some steps run after the point of no return: the code was accepted, or
 * two-factor authentication is already off. A failure there must not turn the
 * answer into an error, because the main change has happened and repeating the
 * request cannot undo or redo it.
 *
 * @see {@link file://./../../../routes/_auth+/mfa-challenge.tsx}
 * @see {@link file://./../../../routes/_layout+/account-details.security.tsx}
 */
import { ShelfError } from "~/utils/error";
import { Logger } from "~/utils/logger";

/**
 * Runs a step whose failure must not stop the request: the failure is logged
 * and the request carries on.
 *
 * @param step - The step to run
 * @param message - What failed, for the log
 * @param userId - The user the step was for
 * @returns What the step returned, or `undefined` when it failed
 */
export async function runBestEffort<T>(
  step: () => Promise<T>,
  message: string,
  userId: string
): Promise<T | undefined> {
  try {
    return await step();
  } catch (cause) {
    Logger.error(
      new ShelfError({
        cause,
        message,
        additionalData: { userId },
        label: "Auth",
      })
    );
    return undefined;
  }
}
