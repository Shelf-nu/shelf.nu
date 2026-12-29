/**
 * Status badges in the asset status palette: an asset's state
 * (`AssetStatusBadge`) and a kit's state (`KitStatusBadge`), drawn as a
 * `StatusPill` in the colours of `useTheme().statusBadge`, plus the red chip
 * each can carry (`OutOfServiceChip`).
 *
 * `AssetStatusBadge` is how a screen draws an asset's own state. It takes the
 * asset's state inputs as one object whose keys are all required, so every
 * screen states each input the badge reads, even when the value is null, and
 * none can be left out by accident. The words and colours follow the shared
 * display rule (`assetBadgeState` in `lib/out-of-service.ts`, from
 * `assetDisplayState` in `@shelf/labels`): Archived wins; "Out of service"
 * replaces "Available"; an asset in custody or checked out keeps its status
 * and gets a red "Out of service" chip beside it.
 *
 * Kits share the asset status vocabulary (Available, In custody, Checked out)
 * and its palette, and take their out-of-service state from their members
 * (`kitBadgeState`, from `kitDisplayState` in `@shelf/labels`): an available
 * kit with an out-of-service member reads "Out of service"; a held kit keeps
 * its status and gets a red "Has out-of-service asset" chip. The booking kit
 * header has booking-scoped states of its own ("Returned"), so it draws a
 * `StatusPill` and `OutOfServiceChip` itself, by the same rule.
 *
 * A status the palette does not know, such as one from a newer server, draws
 * in the neutral pair rather than disappearing.
 *
 * @see {@link file://./status-pill.tsx}
 * @see {@link file://../lib/out-of-service.ts} assetBadgeState, kitBadgeState
 */
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { ASSET_CHIP_LABELS } from "@shelf/labels";

import type { AssetDetail, KitStatus } from "@/lib/api/types";
import { assetBadgeState, kitBadgeState } from "@/lib/out-of-service";
import {
  statusChipStackStyle,
  type StatusPillVariant,
} from "@/lib/status-pill-variants";
import { useTheme } from "@/lib/theme-context";

import { StatusPill, type StatusPillLeading } from "./status-pill";

/**
 * The asset fields the badge reads. Every key is required: pass `null` for a
 * value the screen's payload does not carry, and say why at the call site.
 * A value of `undefined` is a payload from a server that does not send the
 * field, which reads as not set.
 */
export type AssetStatusBadgeAsset = {
  /** The asset's live status: `AVAILABLE`, `IN_CUSTODY` or `CHECKED_OUT`. */
  status: AssetDetail["status"];
  /** When the asset was archived, or null while it is active. */
  archivedAt: AssetDetail["archivedAt"];
  /** When the asset was taken out of service, or null while in service. */
  outOfServiceAt: AssetDetail["outOfServiceAt"];
};

type AssetStatusBadgeProps = {
  /** The asset's state inputs. */
  asset: AssetStatusBadgeAsset;
  /** Which look to draw. */
  variant: StatusPillVariant;
  /** The mark before the label. Defaults to a dot. */
  leading?: StatusPillLeading;
  /**
   * Words to show instead of the live status label, such as the
   * quantity-aware "Partial custody". The colour still follows the status.
   * Ignored while the badge shows "Archived" or "Out of service".
   */
  labelOverride?: string | null;
};

/** One stylesheet per look for the pill-and-chip container. */
const STACK_STYLES = StyleSheet.create({
  row: statusChipStackStyle("row"),
  header: statusChipStackStyle("header"),
  kitList: statusChipStackStyle("kitList"),
  home: statusChipStackStyle("home"),
});

/**
 * Colours for a key of the asset status palette, or the neutral pair for a
 * key it does not know.
 *
 * @param statusKey - An asset or kit status, `ARCHIVED` or `OUT_OF_SERVICE`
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
 * The red chip drawn beside a status pill: "Out of service" for a held asset
 * that is out of service, "Has out-of-service asset" for a held kit with such
 * a member.
 *
 * @param props.variant - The look of the pill it sits beside
 * @param props.label - The chip's words, from `ASSET_CHIP_LABELS`
 * @returns The chip element
 */
export function OutOfServiceChip({
  variant,
  label,
}: {
  variant: StatusPillVariant;
  label: string;
}) {
  const colors = useStatusPaletteColors("OUT_OF_SERVICE");
  return (
    <StatusPill
      variant={variant}
      leading="none"
      colors={colors}
      label={label}
    />
  );
}

/**
 * Lays a status pill and its chip out together: side by side beside a detail
 * title, the chip under the pill on a list row.
 *
 * @param props.variant - The look of the pill
 * @param props.children - The pill, then the chip
 * @returns The container element
 */
export function StatusChipStack({
  variant,
  children,
}: {
  variant: StatusPillVariant;
  children: ReactNode;
}) {
  return <View style={STACK_STYLES[variant]}>{children}</View>;
}

/**
 * An asset's state as a pill, with the red "Out of service" chip beside it
 * for a held asset that is out of service.
 *
 * @param props.asset - The asset's status and state stamps
 * @param props.variant - Which look to draw
 * @param props.leading - The mark before the label, a dot by default
 * @param props.labelOverride - Words in place of the live status label
 * @returns The pill, or the pill and chip
 */
export function AssetStatusBadge({
  asset,
  variant,
  leading = "dot",
  labelOverride,
}: AssetStatusBadgeProps) {
  const badge = assetBadgeState(asset);
  const colors = useStatusPaletteColors(badge.state);
  // The override names the live status in other words, so it applies only
  // while the badge shows that status.
  const showsLiveStatus = badge.state === asset.status;
  const pill = (
    <StatusPill
      variant={variant}
      leading={leading}
      colors={colors}
      label={(showsLiveStatus ? labelOverride : null) ?? badge.label}
    />
  );
  if (!badge.outOfServiceChip) return pill;
  return (
    <StatusChipStack variant={variant}>
      {pill}
      <OutOfServiceChip
        variant={variant}
        label={ASSET_CHIP_LABELS.OUT_OF_SERVICE}
      />
    </StatusChipStack>
  );
}

type KitStatusBadgeProps = {
  /** The kit whose state to draw. */
  kit: { status: KitStatus };
  /**
   * The kit's active members that are out of service. Required, so every kit
   * screen says what it knows; pass an empty list for none.
   */
  outOfServiceAssets: readonly unknown[];
  /** Which look to draw. */
  variant: StatusPillVariant;
};

/**
 * A kit's state as a pill with a leading dot, with the red "Has out-of-service
 * asset" chip beside it for a held kit with an out-of-service member.
 *
 * @param props.kit - The kit
 * @param props.outOfServiceAssets - Its out-of-service members
 * @param props.variant - Which look to draw
 * @returns The pill, or the pill and chip
 */
export function KitStatusBadge({
  kit,
  outOfServiceAssets,
  variant,
}: KitStatusBadgeProps) {
  const badge = kitBadgeState({
    status: kit.status,
    hasOutOfServiceMember: outOfServiceAssets.length > 0,
  });
  const colors = useStatusPaletteColors(badge.state);
  const pill = (
    <StatusPill
      variant={variant}
      leading="dot"
      colors={colors}
      label={badge.label}
    />
  );
  if (!badge.outOfServiceChip) return pill;
  return (
    <StatusChipStack variant={variant}>
      {pill}
      <OutOfServiceChip
        variant={variant}
        label={ASSET_CHIP_LABELS.KIT_HAS_OUT_OF_SERVICE_ASSET}
      />
    </StatusChipStack>
  );
}
