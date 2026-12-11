/**
 * Out-of-Service Since
 *
 * The quiet line beside the status badges in the asset page's header while
 * the asset is out of service: since when, and when it is expected back,
 * marked "Overdue" once that date has passed. It sits where an archived
 * asset shows "Archived on ...", and like that line it appears on every tab.
 * The reason, who did it and the put-back action are on the Overview tab's
 * out-of-service card.
 *
 * Not drawn for an archived asset: archived wins, as on the status badge.
 *
 * @see {@link file://../../routes/_layout+/assets.$assetId.tsx}
 * @see {@link file://./out-of-service-card.tsx}
 */
import { OverdueBadge, useExpectedBack } from "./out-of-service-details";
import { DateS } from "../shared/date";

/** Props for {@link OutOfServiceSince}. */
type OutOfServiceSinceProps = {
  asset: {
    archivedAt: Date | string | null;
    outOfServiceAt: Date | string | null;
    outOfServiceUntil: Date | string | null;
  };
};

/**
 * Renders "Since <date>, expected back <date>", or nothing while the asset is
 * in service or archived.
 *
 * @param props - See {@link OutOfServiceSinceProps}
 */
export function OutOfServiceSince({ asset }: OutOfServiceSinceProps) {
  const { until, overdue } = useExpectedBack(asset.outOfServiceUntil);
  if (!asset.outOfServiceAt || asset.archivedAt) return null;
  return (
    <span className="flex flex-wrap items-center gap-2 text-sm text-gray-600">
      <span>
        Since <DateS date={asset.outOfServiceAt} />
        {until ? (
          <>
            , expected back <DateS date={until} />
          </>
        ) : null}
      </span>
      {overdue ? <OverdueBadge /> : null}
    </span>
  );
}
