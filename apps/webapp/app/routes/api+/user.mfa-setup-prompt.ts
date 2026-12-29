/**
 * Stores the signed-in person's answer to the "turn on two-factor" prompt:
 * `setup`, `snooze` ("Not now") or `decline` ("Don't ask again").
 *
 * Acts only on the session's user; no user id is read from the form.
 *
 * @see {@link file://./../../modules/auth/mfa/setup-prompt.server.ts}
 * @see {@link file://./../../components/layout/mfa-setup-prompt.tsx}
 */
import { type ActionFunctionArgs, data } from "react-router";
import { z } from "zod";
import {
  answerMfaSetupPrompt,
  MFA_PROMPT_ANSWERS,
} from "~/modules/auth/mfa/setup-prompt.server";
import { makeShelfError } from "~/utils/error";
import { assertIsPost, error, parseData, payload } from "~/utils/http.server";

const AnswerSchema = z.object({ answer: z.enum(MFA_PROMPT_ANSWERS) });

export async function action({ context, request }: ActionFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;

  try {
    assertIsPost(request);
    const { answer } = parseData(await request.formData(), AnswerSchema);

    await answerMfaSetupPrompt({ userId, answer });

    return data(payload({ success: true }));
  } catch (cause) {
    const reason = makeShelfError(cause, { userId });
    return data(error(reason), { status: reason.status });
  }
}
