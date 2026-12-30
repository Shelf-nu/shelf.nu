/**
 * The filter chips of the asset list and the kits list, in order, and the
 * status each one sends to `GET /api/mobile/assets` or `GET /api/mobile/kits`.
 * Kits share the asset statuses and their words, so both lists show one set.
 *
 * "Available" leaves out out-of-service assets, and kits with an
 * out-of-service member, on a server that filters by the state. "Out of
 * service" (`status=OUT_OF_SERVICE`) lists every such asset or kit whatever
 * its status, and is shown only when the server says it accepts it (assets:
 * `listCarriesOutOfService`, kits: `kitListFiltersOutOfService`): an older
 * server refuses or fails on a status it does not know. It comes last, so
 * adding it never moves the index of another chip (the "My custody" deep link
 * opens by index).
 *
 * Pure (no React Native, Expo or `@/` imports) so its test runs under Node.
 *
 * @see ./asset-list-filters.test.ts
 * @see {@link file://../app/(tabs)/assets/index.tsx} the asset list
 * @see {@link file://../app/(tabs)/assets/kits/index.tsx} the kits list
 * @see {@link file://./out-of-service.ts} the two server checks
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
 * @param serverKnowsOutOfService - Whether the list's server accepts the
 *   `OUT_OF_SERVICE` status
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
