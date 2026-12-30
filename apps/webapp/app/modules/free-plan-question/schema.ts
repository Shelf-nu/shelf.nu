/**
 * The question "What made you start on the free plan?": its answers and the
 * shape of what the card sends. Shared by the card and the API route.
 *
 * @see {@link file://./service.server.ts} who is asked, and storage
 * @see {@link file://./../../components/layout/free-plan-question.tsx} the card
 */
import { z } from "zod";
import { countCharacters } from "~/utils/count-characters";

/** Stored value of the answer that asks the person to type their own. */
export const OTHER_REASON = "other";

/** The answers, stored by `value`. The last one opens a text field. */
export const FREE_PLAN_REASONS = [
  { value: "look_around", label: "I want to look around on my own first" },
  { value: "free_is_enough", label: "The free plan does what we need" },
  {
    value: "unsure_difference",
    label: "I wasn't sure how Free and Team differ",
  },
  { value: "too_expensive", label: "The Team plan costs too much" },
  { value: "missing_something", label: "Shelf is missing something we need" },
  { value: "needs_approval", label: "Someone else has to approve it" },
  { value: OTHER_REASON, label: "Something else" },
] as const;

/** One stored answer value. */
export type FreePlanReason = (typeof FREE_PLAN_REASONS)[number]["value"];

/** Longest typed answer the form accepts. */
export const REASON_DETAIL_MAX_LENGTH = 300;

const reasonValues = FREE_PLAN_REASONS.map(({ value }) => value) as [
  FreePlanReason,
  ...FreePlanReason[],
];

/** `"true"` or `"false"` from a form, as a boolean. */
const formBoolean = z.enum(["true", "false"]).transform((v) => v === "true");

/**
 * What the card reports: it appeared, it was answered, or it was closed.
 * `afterFirstAsset` travels with each, so a lost "shown" report costs nothing.
 */
export const freePlanQuestionSchema = z
  .object({
    intent: z.enum(["shown", "answer", "close"]),
    afterFirstAsset: formBoolean,
    reason: z.enum(reasonValues).optional(),
    detail: z
      .string()
      .trim()
      .refine(
        (text) => countCharacters(text) <= REASON_DETAIL_MAX_LENGTH,
        `Please keep it to ${REASON_DETAIL_MAX_LENGTH} characters`
      )
      .optional(),
  })
  .superRefine(({ intent, reason, detail }, ctx) => {
    if (intent !== "answer") return;
    if (!reason) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["reason"],
        message: "Please pick an answer",
      });
    }
    if (reason === OTHER_REASON && !detail) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["detail"],
        message: "Please type your answer",
      });
    }
  });

/** Parsed form of {@link freePlanQuestionSchema}. */
export type FreePlanQuestionReport = z.infer<typeof freePlanQuestionSchema>;
