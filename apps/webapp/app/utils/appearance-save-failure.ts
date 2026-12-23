/**
 * Keeps the Appearance card on screen when a theme save gets no answer.
 *
 * The card saves through a fetcher to the account settings action. When that
 * request fails in transit (the connection drops, a gateway gives up), React
 * Router has no action result and throws to the route's error boundary, which
 * replaces the whole settings page. {@link keepAppearanceOnSaveFailure} is the
 * route's `clientAction`: for the appearance save only, it turns that failure
 * into action data, so the card stays, keeps showing the last confirmed
 * theme, and can offer to try again. Every other form on the page is passed
 * straight through.
 *
 * A failed save is unconfirmed, not known to be lost: a response cut off
 * after its headers may still have set the cookie. So the page keeps the last
 * confirmed theme and says the new one could not be confirmed, never that it
 * was not saved.
 *
 * @see {@link file://./scan-submit-failure.ts} the transport-failure helpers it reuses
 * @see {@link file://../components/user/appearance-form.tsx}
 * @see {@link file://../routes/_layout+/account-details.general.tsx}
 */
import { keepScanListOnSubmitFailure } from "./scan-submit-failure";
import { UPDATE_APPEARANCE_INTENT } from "./theme";

/**
 * `clientAction` for the account settings route. Runs the server action and,
 * for the appearance save only, returns a transport failure as action data
 * through the scanner's {@link keepScanListOnSubmitFailure}. The card reads it
 * with `getScanSubmitFailure`.
 *
 * @param args.request - The submitted request; its form data is read from a
 *   clone, so the server action still receives the body
 * @param args.serverAction - Calls the route's server `action`
 * @returns The server action's result, or `ScanSubmitFailureData` with an
 *   error status, so React Router skips revalidation
 * @throws Whatever the server action threw, for any other form or any failure
 *   that is not a transport failure (a redirect, an expired session)
 */
export async function keepAppearanceOnSaveFailure({
  request,
  serverAction,
}: {
  request: Request;
  serverAction: () => Promise<unknown>;
}) {
  const intent = (await request.clone().formData()).get("intent");
  if (intent !== UPDATE_APPEARANCE_INTENT) {
    return serverAction();
  }
  return keepScanListOnSubmitFailure({ serverAction });
}
