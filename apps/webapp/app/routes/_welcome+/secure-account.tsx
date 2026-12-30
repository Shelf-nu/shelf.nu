/**
 * Secure account: the optional "Protect your account" step shown once, right
 * after onboarding, to a signed-in user who has no authenticator app yet.
 *
 * It reuses the enrollment flow of the Security tab (`EnrollAuthenticator`),
 * which posts to that tab's action, so this route has no action of its own.
 * Skipping, or finishing (including saving the backup codes), continues to
 * `next`, the page onboarding was heading to. Skipping also counts as "Not
 * now" for the two-factor prompt the app layout shows, so the person is not
 * asked again straight away. SSO users and users who already have an
 * authenticator never see it.
 *
 * @see {@link file://./onboarding.tsx} the redirect that sends people here
 * @see {@link file://./../_layout+/account-details.security.tsx} the action the enrollment posts to
 */
import { useState } from "react";
import type { Prisma } from "@prisma/client";
import type {
  LoaderFunctionArgs,
  MetaFunction,
  ShouldRevalidateFunctionArgs,
} from "react-router";
import { data, Link, redirect, useFetcher, useLoaderData } from "react-router";
import { MFA_SETUP_PROMPT_ACTION } from "~/components/layout/mfa-setup-prompt";
import { EnrollAuthenticator } from "~/components/mfa/enroll-authenticator";
import { Button } from "~/components/shared/button";
import { hasVerifiedFactor } from "~/modules/auth/mfa/factors.server";
import { getUserByID } from "~/modules/user/service.server";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import { makeShelfError } from "~/utils/error";
import {
  error,
  getCurrentSearchParams,
  payload,
  safeRedirect,
} from "~/utils/http.server";

export const meta: MetaFunction = () => [
  { title: appendToMetaTitle("Protect your account") },
];

/**
 * Sends SSO users and users who already have an authenticator on to `next`;
 * everyone else gets the page.
 *
 * @param args.context - The load context holding the signed-in session
 * @param args.request - The page request; `next` is the destination afterwards
 * @returns `{ next }` with `next` already made safe (falls back to `/`), or a redirect to it
 * @throws The error response when a lookup fails
 */
export async function loader({ context, request }: LoaderFunctionArgs) {
  const { userId } = context.getSession();

  try {
    const next = safeRedirect(getCurrentSearchParams(request).get("next"), "/");

    const user = await getUserByID(userId, {
      select: { sso: true } satisfies Prisma.UserSelect,
    });
    // An identity provider owns sign-in security for SSO users.
    if (user.sso) return redirect(next);

    if (await hasVerifiedFactor(userId)) return redirect(next);

    return payload({ next });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    throw data(error(reason), { status: reason.status });
  }
}

/**
 * Keeps this loader from re-running after a form or fetcher submission.
 *
 * Confirming the enrollment posts to the Security tab's action, which then
 * revalidates this route. The loader would see the new verified factor and
 * redirect to `next` before the one-time backup codes are shown, so a
 * submission never revalidates here. Plain navigations keep the default.
 *
 * @param args - The revalidation arguments React Router passes
 * @returns `false` after a submission, otherwise React Router's default
 */
export function shouldRevalidate({
  formMethod,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (formMethod) return false;
  return defaultShouldRevalidate;
}

/** The step's page: the enrollment flow with a way out until the authenticator is confirmed. */
export default function SecureAccount() {
  const { next } = useLoaderData<typeof loader>();
  const [done, setDone] = useState(false);

  return (
    <div className="px-6 py-10 md:px-12">
      <h1 className="mb-2 text-[24px] font-semibold">Protect your account</h1>
      <p className="mb-6 text-gray-600">
        Add a second step to your sign-in. It takes about a minute, and you can
        also do it later from your account settings.
      </p>

      {done ? (
        <div className="flex flex-col items-start gap-3">
          <p className="text-sm text-gray-700">
            Your account is now protected with an authenticator app.
          </p>
          <Button to={next}>Continue</Button>
        </div>
      ) : (
        <EnrollAuthenticator
          onDone={() => setDone(true)}
          wayOut={
            <div className="mt-6">
              <SkipButton next={next} />
            </div>
          }
        />
      )}
    </div>
  );
}

/**
 * "Skip for now": stores the skip as a "Not now" answer to the two-factor
 * prompt, then continues to `next`. Without it, the app would ask again the
 * moment the person arrives. The endpoint saves first and then redirects to
 * `next`, so the first page already knows about the skip. If saving fails,
 * the person can try again or continue anyway.
 *
 * @param props.next - Where onboarding was heading, already made safe
 */
function SkipButton({ next }: { next: string }) {
  const fetcher = useFetcher<{ error?: { message?: string } | null }>();
  const saving = fetcher.state !== "idle";
  // `payload()` stamps `error: null` on success, so test the value.
  const failed = fetcher.state === "idle" && fetcher.data?.error != null;

  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        type="button"
        variant="secondary"
        disabled={saving}
        onClick={() => {
          void fetcher.submit(
            { answer: "snooze", redirectTo: next },
            { method: "post", action: MFA_SETUP_PROMPT_ACTION }
          );
        }}
      >
        {saving ? "Skipping..." : "Skip for now"}
      </Button>
      {failed ? (
        <p role="alert" className="text-sm text-error-600">
          We could not save that. Try again, or{" "}
          <Link to={next} className="underline">
            continue anyway
          </Link>
          .
        </p>
      ) : null}
    </div>
  );
}
