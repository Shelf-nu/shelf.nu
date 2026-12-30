/**
 * The floating cards in the bottom-right corner of the app: the asset import
 * and the free plan question. One at a time, and the import goes first.
 *
 * The loader reports a finished import for longer than its card stays up, so
 * the question goes by the card on screen, not by the loader.
 *
 * @see {@link file://./../../routes/_layout+/_layout.tsx} mounts this once
 * @see {@link file://./asset-import-card.tsx}
 * @see {@link file://./free-plan-question.tsx}
 */
import { useState } from "react";
import type { AssetImportStatusPayload } from "~/modules/asset-import/types";
import type { FreePlanQuestionPayload } from "~/modules/free-plan-question/service.server";
import { AssetImportCard } from "./asset-import-card";
import { FreePlanQuestion } from "./free-plan-question";

/** Props for {@link CornerCards}. */
type CornerCardsProps = {
  /** The import to show, or null when there is none. */
  activeImport: AssetImportStatusPayload | null;
  /** From the layout loader; null when this person is not asked. */
  question: FreePlanQuestionPayload | null;
};

/**
 * Shows the import card, or the question once the corner is free.
 *
 * @param props - See {@link CornerCardsProps}
 */
export function CornerCards({ activeImport, question }: CornerCardsProps) {
  const [importShown, setImportShown] = useState(false);
  return (
    <>
      {activeImport ? (
        <AssetImportCard
          key={activeImport.id}
          initial={activeImport}
          onShownChange={setImportShown}
        />
      ) : null}
      <FreePlanQuestion question={question} cornerTaken={importShown} />
    </>
  );
}
