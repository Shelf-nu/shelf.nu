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
 * @see {@link file://./scan-submit-failure.ts} the transport classifier it reuses
 * @see {@link file://../components/user/appearance-form.tsx}
 * @see {@link file://../routes/_layout+/account-details.general.tsx}
 */
import { data } from "react-router";
import { classifyScanSubmitFailure } from "./scan-submit-failure";
import type { ScanSubmitFailure } from "./scan-submit-failure";
import { UPDATE_APPEARANCE_INTENT } from "./theme";

/** Action data returned in place of a theme save that got no answer. */
export type AppearanceSaveFailureData = {
  appearanceSaveFailure: ScanSubmitFailure;
};

/**
 * Status reported to the router when no response arrived. Any value of 400 or
 * above makes React Router skip revalidation, so the page keeps the theme it
 * already has instead of asking a server that just failed to answer.
 */
const NO_RESPONSE_STATUS = 503;

/**
 * `clientAction` for the account settings route. Runs the server action and,
 * for the appearance save, returns a transport failure as action data.
 *
 * @param args.request - The submitted request; its form data is read from a
 *   clone, so the server action still receives the body
 * @param args.serverAction - Calls the route's server `action`
 * @returns The server action's result, or {@link AppearanceSaveFailureData}
 * @throws Whatever the server action threw, for any other form or any failure
 *   that is not a transport failure (a redirect, an expired session)
 */
export async function keepAppearanceOnSaveFailure<T>({
  request,
  serverAction,
}: {
  request: Request;
  serverAction: () => Promise<T>;
}) {
  const intent = (await request.clone().formData()).get("intent");
  if (intent !== UPDATE_APPEARANCE_INTENT) {
    return serverAction();
  }
  try {
    return await serverAction();
  } catch (thrown) {
    const failure = classifyScanSubmitFailure(thrown);
    if (!failure) {
      throw thrown;
    }
    return data<AppearanceSaveFailureData>(
      { appearanceSaveFailure: failure },
      { status: failure.status ?? NO_RESPONSE_STATUS }
    );
  }
}

/**
 * Reads a failed theme save out of a fetcher's data, if that is what it is.
 *
 * @param fetcherData - The appearance fetcher's `data`
 * @returns The failure, or `null` for any other result
 */
export function getAppearanceSaveFailure(
  fetcherData: unknown
): ScanSubmitFailure | null {
  if (
    typeof fetcherData !== "object" ||
    fetcherData === null ||
    !("appearanceSaveFailure" in fetcherData)
  ) {
    return null;
  }
  const failure = (fetcherData as AppearanceSaveFailureData)
    .appearanceSaveFailure;
  return failure && typeof failure.kind === "string" ? failure : null;
}
