/**
 * The asset list's filter chips, in order, and the status each one sends to
 * `GET /api/mobile/assets`.
 *
 * "Available" leaves out out-of-service assets on a server that knows the
 * state. "Out of service" (`status=OUT_OF_SERVICE`) lists every out-of-service
 * asset whatever its status, and is shown only when the server's rows show it
 * knows the state (see `listCarriesOutOfService`): an older server answers an
 * unknown status with a 400. It comes last, so adding it never moves the index
 * of another chip (the "My custody" deep link opens by index).
 *
 * Pure (no React Native, Expo or `@/` imports) so its test runs under Node.
 *
 * @see ./asset-list-filters.test.ts
 * @see {@link file://../app/(tabs)/assets/index.tsx} the list
 * @see {@link file://./out-of-service.ts} listCarriesOutOfService
 */
import { ASSET_DISPLAY_STATE_LABELS, ASSET_STATUS_LABELS } from "@shelf/labels";

/** One chip: its words, the `status` it sends, or the "My custody" switch. */
export type AssetListFilter = {
  label: string;
  /** The `status` query value; `""` sends none. */
  status: string;
  myCustody?: boolean;
};

/** Index of the "My custody" chip, which the Home deep link opens. */
export const MY_CUSTODY_FILTER_INDEX = 1;

const BASE_FILTERS: readonly AssetListFilter[] = [
  { label: "All", status: "" },
  // Sentence case to sit beside the @shelf/labels chips below. It is a
  // custodian filter, not a status, so the package has no entry for it.
  { label: "My custody", status: "", myCustody: true },
  // From @shelf/labels, so a chip spells a status exactly as the status badge
  // on the rows does.
  { label: ASSET_STATUS_LABELS.AVAILABLE, status: "AVAILABLE" },
  { label: ASSET_STATUS_LABELS.IN_CUSTODY, status: "IN_CUSTODY" },
  { label: ASSET_STATUS_LABELS.CHECKED_OUT, status: "CHECKED_OUT" },
];

const OUT_OF_SERVICE_FILTER: AssetListFilter = {
  label: ASSET_DISPLAY_STATE_LABELS.OUT_OF_SERVICE,
  status: "OUT_OF_SERVICE",
};

const WITH_OUT_OF_SERVICE: readonly AssetListFilter[] = [
  ...BASE_FILTERS,
  OUT_OF_SERVICE_FILTER,
];

/**
 * The chips to show.
 *
 * @param serverKnowsOutOfService - Whether the list rows carry the
 *   out-of-service state
 * @returns The chips, the same array for the same answer
 */
export function assetListFilters(
  serverKnowsOutOfService: boolean
): readonly AssetListFilter[] {
  return serverKnowsOutOfService ? WITH_OUT_OF_SERVICE : BASE_FILTERS;
}

/**
 * The chip index to keep for a stored choice, given the chips on screen now.
 * A choice past the end (the "Out of service" chip went away with a workspace
 * switch) falls back to "All". The list stores the result as its new choice,
 * so the chip coming back later does not reselect itself.
 *
 * @param stored - The index the operator chose last
 * @param chipCount - How many chips show now
 * @returns The index to show and to store
 */
export function keptFilterIndex(stored: number, chipCount: number): number {
  return stored < chipCount ? stored : 0;
}
