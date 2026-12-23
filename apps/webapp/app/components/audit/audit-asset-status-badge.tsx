import {
  AUDIT_ASSET_STATUS_LABELS,
  AUDIT_ASSET_STATUS_TONES,
  AUDIT_RESULT_LABELS,
} from "@shelf/labels";
import type { AuditStatusLabel } from "~/modules/audit/audit-filter-utils";

import { toneBadgeColors } from "~/utils/status-tone-colors";
import { Badge } from "../shared/badge";

interface AuditAssetStatusBadgeProps {
  status: AuditStatusLabel;
}

/**
 * The tone for each displayed label. The component receives an
 * `AuditStatusLabel` (the words, not the enum): "Not scanned" and "Missing"
 * are the same PENDING row before and after the audit closes, and a located
 * pool counted short reads as a warning, as its figure does in the Complete
 * Audit dialog. The words always differ, so colour is never the only sign.
 */
const TONE_BY_LABEL: Record<
  AuditStatusLabel,
  (typeof AUDIT_ASSET_STATUS_TONES)[keyof typeof AUDIT_ASSET_STATUS_TONES]
> = {
  [AUDIT_ASSET_STATUS_LABELS.PENDING]: AUDIT_ASSET_STATUS_TONES.PENDING,
  [AUDIT_ASSET_STATUS_LABELS.FOUND]: AUDIT_ASSET_STATUS_TONES.FOUND,
  [AUDIT_ASSET_STATUS_LABELS.MISSING]: AUDIT_ASSET_STATUS_TONES.MISSING,
  [AUDIT_ASSET_STATUS_LABELS.UNEXPECTED]: AUDIT_ASSET_STATUS_TONES.UNEXPECTED,
  [AUDIT_RESULT_LABELS.countedShort]: "warning",
  [AUDIT_RESULT_LABELS.notCounted]: AUDIT_ASSET_STATUS_TONES.PENDING,
};

/**
 * Badge showing one asset's outcome within an audit.
 *
 * Shown under the "ALL" filter, where rows of every outcome are mixed together.
 * The colour comes from the tone `@shelf/labels` assigns the status, so the
 * companion app's scan list ranks the same outcomes the same way.
 */
export function AuditAssetStatusBadge({ status }: AuditAssetStatusBadgeProps) {
  const colors = toneBadgeColors(TONE_BY_LABEL[status]);

  return (
    <Badge color={colors.bg} textColor={colors.text} withDot={false}>
      {status}
    </Badge>
  );
}
