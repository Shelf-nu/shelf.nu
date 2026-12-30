/**
 * Stores the signed-in person's answer to the "turn on two-factor" prompt:
 * `setup`, `snooze` ("Not now") or `decline` ("Don't ask again").
 *
 * Acts only on the session's user; no user id is read from the form. With a
 * `redirectTo`, the answer is saved first and the response then redirects
 * there, so the next page already sees the answer (a fetcher that receives a
 * redirect navigates to it). Every success also sets the
 * `account-setup-reminder` cookie, so the next page loads skip the lookup.
 *
 * @see {@link file://./../../modules/auth/mfa/setup-prompt.server.ts}
 * @see {@link file://./../../components/layout/mfa-setup-prompt.tsx}
 * @see {@link file://./../_welcome+/secure-account.tsx} Posts "Not now" on skip
 */
import { type ActionFunctionArgs, data, redirect } from "react-router";
import { z } from "zod";
import {
  answerMfaSetupPrompt,
  MFA_PROMPT_ANSWERS,
} from "~/modules/auth/mfa/setup-prompt.server";
import { setCookie } from "~/utils/cookies.server";
import { makeShelfError } from "~/utils/error";
import {
  assertIsPost,
  error,
  parseData,
  payload,
  safeRedirect,
} from "~/utils/http.server";

const AnswerSchema = z.object({
  answer: z.enum(MFA_PROMPT_ANSWERS),
  redirectTo: z.string().optional(),
});

/**
 * Saves the answer for the session's user.
 *
 * @param args.context - The load context holding the signed-in session
 * @param args.request - A POST with `answer` and an optional `redirectTo`
 * @returns A redirect to `redirectTo` (made safe) when given, otherwise
 *   `{ success: true }`; the error payload with its status on failure
 */
export async function action({ context, request }: ActionFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;

  try {
    assertIsPost(request);
    const { answer, redirectTo } = parseData(
      await request.formData(),
      AnswerSchema
    );

    const cookie = await answerMfaSetupPrompt({ userId, answer });
    const headers = [setCookie(cookie)];

    if (redirectTo) return redirect(safeRedirect(redirectTo), { headers });
    return data(payload({ success: true }), { headers });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(error(reason), { status: reason.status });
  }
}
