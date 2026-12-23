/**
 * Reading how a failed request ended.
 *
 * `apiFetch` answers a failed call with an error, and the caller has to know
 * more than that: may the server have applied the change anyway, and does the
 * server have the route at all? Every flow that must not claim "it failed"
 * for a change that may have landed asks here.
 *
 * Pure (no React Native, Expo or `@/` imports), so its test runs under Node.
 *
 * @see ./api/client.ts apiFetch, which sets `status` and `notSent`
 * @see ./request-outcome.test.ts
 */

/**
 * Whether a request without a success may still have been applied.
 *
 * A 5xx answer, a gateway timeout included, does not say the server refused
 * the request, so it counts like no answer at all. A 4xx is a refusal:
 * nothing changed. A request that never left the phone (`notSent`: the
 * session failed its checks first) changed nothing either.
 *
 * @param result.status - The HTTP status of the answer. Undefined when no
 *   readable answer arrived: offline, a timeout, or a body the app could not
 *   read
 * @param result.notSent - True when no request was made
 * @returns true for a sent request with no status or with a 5xx
 */
export function isUnconfirmedRequest({
  status,
  notSent,
}: {
  status?: number;
  notSent?: boolean;
}): boolean {
  if (notSent) return false;
  return status === undefined || status >= 500;
}

/**
 * Whether a failed answer means the server does not have the route.
 *
 * The mobile routes answer their own refusals, a 404 for a record the member
 * cannot open included, with an error body. A 404 or 405 without one comes
 * from a server that does not know the path: the web's catch-all route has a
 * loader and no action, so it answers a POST with 405.
 *
 * @param answer.status - The HTTP status of the answer
 * @param answer.errorDetails - The parsed error body, if there was one
 * @returns true when the path is unknown to the server
 */
export function serverLacksRoute(answer: {
  status?: number;
  errorDetails?: unknown;
}): boolean {
  return (
    (answer.status === 404 || answer.status === 405) && !answer.errorDetails
  );
}
