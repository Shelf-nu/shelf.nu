/**
 * Out-of-Service Card
 *
 * The block under the asset page's header while the asset is out of service.
 * It prints the state in words (reason, since, by whom, expected back with an
 * "Overdue" mark) rather than leaving it to the status badge's hover card,
 * which a touch screen cannot open. Every role that can see the asset sees it;
 * members holding `asset: out-of-service` also get "Put back in service" here.
 *
 * Not drawn for an archived asset: archived wins, as on the status badge, and
 * the header says when it was archived. Reinstating brings the card back.
 *
 * @see {@link file://../../routes/_layout+/assets.$assetId.tsx}
 * @see {@link file://./out-of-service-details.tsx}
 */
import { useRef, useState } from "react";
import {
  ASSET_DISPLAY_STATE_LABELS,
  OUT_OF_SERVICE_ACTION_LABELS,
} from "@shelf/labels";
import { WrenchIcon } from "lucide-react";
import { useCanTakeAssetsOutOfService } from "~/hooks/use-can-take-assets-out-of-service";
import type { UserNameFields } from "~/utils/user";
import {
  outOfServiceFieldsOf,
  type OutOfServiceColumns,
} from "./asset-status-badge/out-of-service-fields";
import { OutOfServiceDetails } from "./out-of-service-details";
import { PutBackInServiceDialog } from "./put-back-in-service-dialog";
import { Button } from "../shared/button";

/** The asset as the asset page's loader hands it over. */
type OutOfServiceCardAsset = OutOfServiceColumns & {
  id: string;
  title: string;
  archivedAt: Date | string | null;
  /** Who took it out; null once that member has been removed. */
  outOfServiceBy: UserNameFields | null;
};

/** Props for {@link OutOfServiceCard}. */
type OutOfServiceCardProps = {
  asset: OutOfServiceCardAsset;
  /**
   * Where focus goes after a put-back from the card: the put-back removes the
   * card, its button included, so the page names an element that stays.
   */
  focusAfterPutBack: () => HTMLElement | null;
};

/**
 * Renders the card, or nothing while the asset is in service or archived.
 *
 * @param props - See {@link OutOfServiceCardProps}
 */
export function OutOfServiceCard({
  asset,
  focusAfterPutBack,
}: OutOfServiceCardProps) {
  if (!asset.outOfServiceAt || asset.archivedAt) return null;
  return (
    <OutOfServiceCardShown
      asset={asset}
      focusAfterPutBack={focusAfterPutBack}
    />
  );
}

/**
 * The card while it is drawn. The put-back dialog's open flag lives here, so
 * it goes when the card goes: a put-back that lands unmounts the dialog with
 * the card, before the dialog can report itself closed.
 *
 * @param props - See {@link OutOfServiceCardProps}; the asset is out of
 *   service and not archived
 */
function OutOfServiceCardShown({
  asset,
  focusAfterPutBack,
}: OutOfServiceCardProps) {
  const canPutBack = useCanTakeAssetsOutOfService();
  const [isPutBackOpen, setIsPutBackOpen] = useState(false);
  const putBackButtonRef = useRef<HTMLButtonElement>(null);

  return (
    <section
      aria-labelledby="out-of-service-card-title"
      className="mb-4 rounded border border-error-200 bg-error-25 p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        {/* A real basis, so the button wraps below the details on a phone
            instead of squeezing them. */}
        <div className="flex min-w-0 grow basis-64 flex-col gap-2">
          <h2
            id="out-of-service-card-title"
            className="flex items-center gap-2 text-base font-semibold text-error-700"
          >
            <WrenchIcon className="size-4" aria-hidden />
            {ASSET_DISPLAY_STATE_LABELS.OUT_OF_SERVICE}
          </h2>
          <OutOfServiceDetails
            fields={outOfServiceFieldsOf(asset)}
            by={asset.outOfServiceBy}
          />
        </div>
        {canPutBack ? (
          <Button
            ref={putBackButtonRef}
            type="button"
            variant="secondary"
            onClick={() => setIsPutBackOpen(true)}
          >
            {OUT_OF_SERVICE_ACTION_LABELS.PUT_BACK}
          </Button>
        ) : null}
      </div>

      {canPutBack && isPutBackOpen ? (
        <PutBackInServiceDialog
          assetId={asset.id}
          assetTitle={asset.title}
          open={isPutBackOpen}
          onOpenChange={setIsPutBackOpen}
          // Cancel leaves the card, and its button, on screen.
          returnFocusTo={() => putBackButtonRef.current ?? focusAfterPutBack()}
        />
      ) : null}
    </section>
  );
}
