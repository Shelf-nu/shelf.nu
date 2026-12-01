/**
 * Status badges in the asset status palette: an asset's status
 * (`AssetStatusBadge`) and a kit's status (`KitStatusBadge`), drawn as a
 * `StatusPill` in the colours of `useTheme().statusBadge` with the words from
 * `formatStatus`.
 *
 * `AssetStatusBadge` is how a screen draws an asset's own status. It takes the
 * asset's status inputs as one object whose keys are all required, so every
 * screen states each input the badge reads, even when the value is null, and
 * none can be left out by accident.
 *
 * An archived asset shows one calm "Archived" badge in place of its live
 * status (see `assetBadgeStatus`).
 *
 * Kits share the asset status vocabulary (Available, In custody, Checked out)
 * and its palette. A booking-scoped kit state (the booking kit header) is not a
 * kit status and draws a `StatusPill` itself.
 *
 * A status the palette does not know, such as one from a newer server, draws
 * in the neutral pair rather than disappearing.
 *
 * @see {@link file://./status-pill.tsx}
 * @see {@link file://../lib/archived-assets.ts} assetBadgeStatus
 */
import type { AssetDetail, KitStatus } from "@/lib/api/types";
import { assetBadgeStatus, isArchivedAsset } from "@/lib/archived-assets";
import { formatStatus } from "@/lib/constants";
import type { StatusPillVariant } from "@/lib/status-pill-variants";
import { useTheme } from "@/lib/theme-context";

import { StatusPill, type StatusPillLeading } from "./status-pill";

/**
 * The asset fields the badge reads. Every key is required: pass `null` for a
 * value the screen's payload does not carry, and say why at the call site.
 */
export type AssetStatusBadgeAsset = {
  /** The asset's live status: `AVAILABLE`, `IN_CUSTODY` or `CHECKED_OUT`. */
  status: AssetDetail["status"];
  /** When the asset was archived, or null while it is active. */
  archivedAt: AssetDetail["archivedAt"];
};

type AssetStatusBadgeProps = {
  /** The asset's status inputs. */
  asset: AssetStatusBadgeAsset;
  /** Which look to draw. */
  variant: StatusPillVariant;
  /** The mark before the label. Defaults to a dot. */
  leading?: StatusPillLeading;
  /**
   * Words to show instead of the live status label, such as the
   * quantity-aware "Partial custody". The colour still follows the status.
   * Ignored for an archived asset, which always reads "Archived".
   */
  labelOverride?: string | null;
};

/**
 * Colours for a key of the asset status palette, or the neutral pair for a
 * key it does not know.
 *
 * @param statusKey - An asset or kit status, or `ARCHIVED`
 * @returns The fill and ink for the pill
 */
function useStatusPaletteColors(statusKey: string) {
  const { colors, statusBadge } = useTheme();
  return (
    statusBadge[statusKey] ?? {
      bg: colors.backgroundTertiary,
      text: colors.muted,
    }
  );
}

/**
 * An asset's status as a pill. Archived wins over the live status.
 *
 * @param props.asset - The asset's status and archive stamp
 * @param props.variant - Which look to draw
 * @param props.leading - The mark before the label, a dot by default
 * @param props.labelOverride - Words in place of the live status label
 * @returns The pill element
 */
export function AssetStatusBadge({
  asset,
  variant,
  leading = "dot",
  labelOverride,
}: AssetStatusBadgeProps) {
  const statusKey = assetBadgeStatus(asset);
  const colors = useStatusPaletteColors(statusKey);
  const liveLabelOverride = isArchivedAsset(asset) ? null : labelOverride;
  return (
    <StatusPill
      variant={variant}
      leading={leading}
      colors={colors}
      label={liveLabelOverride ?? formatStatus(statusKey)}
    />
  );
}

type KitStatusBadgeProps = {
  /** The kit whose own status to draw. */
  kit: { status: KitStatus };
  /** Which look to draw. */
  variant: StatusPillVariant;
};

/**
 * A kit's own status as a pill with a leading dot.
 *
 * @param props.kit - The kit
 * @param props.variant - Which look to draw
 * @returns The pill element
 */
export function KitStatusBadge({ kit, variant }: KitStatusBadgeProps) {
  const colors = useStatusPaletteColors(kit.status);
  return (
    <StatusPill
      variant={variant}
      leading="dot"
      colors={colors}
      label={formatStatus(kit.status)}
    />
  );
}
