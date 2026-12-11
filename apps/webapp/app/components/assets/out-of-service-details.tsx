/**
 * Out-of-Service Details
 *
 * The facts of an asset's out-of-service state as a short list: why, since
 * when, by whom (where the caller fetched the person) and when it is expected
 * back, marked "Overdue" once that date has passed. Shared by the status
 * badge's hover card. The asset page's header line reads the same expected-back
 * date and "Overdue" mark through {@link useExpectedBack}.
 *
 * "Overdue" compares the expected-back calendar date with today in the
 * viewer's time zone, the zone the root loader resolves for every request, so
 * the server render and the browser agree on the day.
 *
 * @see {@link file://./asset-status-badge/asset-status-badge.tsx}
 * @see {@link file://./out-of-service-card.tsx}
 * @see {@link file://./out-of-service-since.tsx}
 */
import { outOfServiceIsOverdue, toOutOfServiceDateString } from "@shelf/labels";
import { useFormatPrefs } from "~/hooks/use-format-prefs";
import { BADGE_COLORS } from "~/utils/badge-colors";
import { getTodayInUserTimezone } from "~/utils/date-fns";
import { tw } from "~/utils/tw";
import type { UserNameFields } from "~/utils/user";
import { resolveUserDisplayName } from "~/utils/user";
import type { OutOfServiceFields } from "./asset-status-badge/out-of-service-fields";
import { Badge } from "../shared/badge";
import { DateS } from "../shared/date";

/** Props for {@link OutOfServiceDetails}. */
type OutOfServiceDetailsProps = {
  /** The asset's state; `at` is set (the asset is out of service). */
  fields: OutOfServiceFields;
  /**
   * Who took it out of service. Omit where the row carries no person (lists);
   * `null` when that member has since been removed, in which case the line is
   * left out.
   */
  by?: UserNameFields | null;
  className?: string;
};

/** The expected-back date as the page prints it, and whether it has passed. */
export type ExpectedBack = {
  /** A bare `YYYY-MM-DD`, or null when no date was given. */
  until: string | null;
  /** Whether that date is before today in the viewer's time zone. */
  overdue: boolean;
};

/**
 * Reads the expected-back date and whether it is overdue, in the viewer's
 * time zone.
 *
 * @param untilValue - The stored `outOfServiceUntil`, or null
 * @returns See {@link ExpectedBack}
 */
export function useExpectedBack(
  untilValue: Date | string | null
): ExpectedBack {
  const { timeZone } = useFormatPrefs();
  // A bare `YYYY-MM-DD`: formatted field by field, never shifted by a zone.
  const until = toOutOfServiceDateString(untilValue);
  const overdue =
    until !== null &&
    outOfServiceIsOverdue({ until, today: getTodayInUserTimezone(timeZone) });
  return { until, overdue };
}

/** The amber "Overdue" mark beside a passed expected-back date. */
export function OverdueBadge() {
  return (
    <Badge
      color={BADGE_COLORS.amber.bg}
      textColor={BADGE_COLORS.amber.text}
      withDot={false}
    >
      Overdue
    </Badge>
  );
}

/**
 * Lists the reason, since, by whom and expected-back date.
 *
 * @param props - See {@link OutOfServiceDetailsProps}
 */
export function OutOfServiceDetails({
  fields,
  by,
  className,
}: OutOfServiceDetailsProps) {
  const { until, overdue } = useExpectedBack(fields.until);
  const byName = by ? resolveUserDisplayName(by) : "";

  return (
    // `minmax(0,1fr)`: a plain `1fr` column never narrows below the reason's
    // longest word (a link or a serial), so that word would run past the card.
    <dl
      className={tw(
        "grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm",
        className
      )}
    >
      <dt className="text-gray-500">Reason</dt>
      <dd className="break-words text-gray-900">{fields.reason}</dd>

      {fields.at ? (
        <>
          <dt className="text-gray-500">Since</dt>
          <dd className="text-gray-900">
            <DateS date={fields.at} />
          </dd>
        </>
      ) : null}

      {byName ? (
        <>
          <dt className="text-gray-500">By</dt>
          <dd className="text-gray-900">{byName}</dd>
        </>
      ) : null}

      {until ? (
        <>
          <dt className="text-gray-500">Expected back</dt>
          <dd className="flex flex-wrap items-center gap-2 text-gray-900">
            <DateS date={until} />
            {overdue ? <OverdueBadge /> : null}
          </dd>
        </>
      ) : null}
    </dl>
  );
}
