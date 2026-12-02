/**
 * Out-of-Service Schemas
 *
 * The one rule for what a member may send when taking an asset out of
 * service: a reason and an optional expected-back date. Shared by the web
 * forms, the web actions and the mobile route, so all of them accept and
 * refuse the same input. Client-safe: no server imports.
 *
 * @see {@link file://./out-of-service.server.ts} the services that store it
 * @see {@link file://./../../routes/_layout+/assets.$assetId.tsx} the single intents
 * @see {@link file://./../../routes/api+/assets.bulk-out-of-service.ts} the bulk route
 * @see {@link file://./../../routes/api+/mobile+/asset.out-of-service.ts} the mobile route
 */
import {
  OUT_OF_SERVICE_REASON_MAX_LENGTH,
  OUT_OF_SERVICE_REASON_MIN_LENGTH,
} from "@shelf/labels";
import { z } from "zod";
import { stripMarkdocDelimiters } from "~/utils/markdoc-sanitize";
import { MAX_LIST_ITEMS, requiredError } from "~/utils/zod";

/** A bare calendar date, `YYYY-MM-DD`. */
const BARE_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Whether `value` is a bare `YYYY-MM-DD` that names a real calendar day:
 * "2026-02-30" has the shape but no such day, and comes back from `Date` as
 * another one.
 *
 * @param value - The trimmed input
 */
function isCalendarDate(value: string): boolean {
  if (!BARE_DATE.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.toISOString().slice(0, 10) === value;
}

/**
 * Why the asset is out of service, checked in this order:
 *
 * 1. The text as sent is at most {@link OUT_OF_SERVICE_REASON_MAX_LENGTH}
 *    characters, so the delimiter strip only ever sees a bounded string.
 * 2. Markdoc delimiters are removed (the reason is written into a note that
 *    renders through Markdoc), a NUL character counts as whitespace (Postgres
 *    text cannot store it), runs of whitespace become one space (the reason
 *    reads as one line in badges, tooltips and exports), and the result is
 *    trimmed.
 * 3. What is left is at least {@link OUT_OF_SERVICE_REASON_MIN_LENGTH}
 *    characters, so text that is only delimiters or spaces is refused.
 */
export const outOfServiceReasonSchema = z
  .string(requiredError("Say why the asset is out of service."))
  .max(
    OUT_OF_SERVICE_REASON_MAX_LENGTH,
    `Keep the reason to ${OUT_OF_SERVICE_REASON_MAX_LENGTH} characters or fewer.`
  )
  .transform((value) =>
    stripMarkdocDelimiters(value)
      .replaceAll("\u0000", " ")
      .replace(/\s+/g, " ")
      .trim()
  )
  .pipe(
    z
      .string()
      .min(
        OUT_OF_SERVICE_REASON_MIN_LENGTH,
        `Give a reason of at least ${OUT_OF_SERVICE_REASON_MIN_LENGTH} characters.`
      )
  );

/**
 * The optional expected-back date: a bare `YYYY-MM-DD` naming a real day, or
 * nothing. Blank, absent and `null` all mean "no date" and come out as `null`;
 * blankness is decided before the date is read. A date in the past is
 * accepted: the asset then reads as overdue.
 */
export const outOfServiceUntilSchema = z
  .string()
  .nullish()
  .transform((value) => {
    const trimmed = value?.trim() ?? "";
    return trimmed === "" ? null : trimmed;
  })
  .refine(
    (value) => value === null || isCalendarDate(value),
    "Enter the expected back date as a real date (YYYY-MM-DD)."
  );

/** Taking one asset out of service: the reason and the optional date. */
export const TakeOutOfServiceSchema = z.object({
  reason: outOfServiceReasonSchema,
  until: outOfServiceUntilSchema,
});

/** What {@link TakeOutOfServiceSchema} hands a service once it has parsed. */
export type TakeOutOfServiceInput = z.output<typeof TakeOutOfServiceSchema>;

/** The intent that takes assets out of service, on the web actions. */
export const TAKE_OUT_OF_SERVICE_INTENT = "take-out-of-service";

/** The intent that puts assets back in service, on the web actions. */
export const PUT_BACK_IN_SERVICE_INTENT = "put-back-in-service";

/** The selection a bulk request acts on; may be the select-all marker. */
const bulkAssetIds = z.string().array().max(MAX_LIST_ITEMS).min(1);

/**
 * What the bulk out-of-service route accepts. One reason and one date apply
 * to every asset taken out; putting back takes the selection only.
 */
export const BulkOutOfServiceSchema = z.discriminatedUnion("intent", [
  z.object({
    intent: z.literal(TAKE_OUT_OF_SERVICE_INTENT),
    assetIds: bulkAssetIds,
    reason: outOfServiceReasonSchema,
    until: outOfServiceUntilSchema,
  }),
  z.object({
    intent: z.literal(PUT_BACK_IN_SERVICE_INTENT),
    assetIds: bulkAssetIds,
  }),
]);
