/**
 * The per-asset audit status badge: its words and its tone.
 *
 * @see {@link file://./audit-asset-status-badge.tsx}
 */
import { AUDIT_ASSET_STATUS_LABELS, AUDIT_RESULT_LABELS } from "@shelf/labels";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { toneBadgeColors } from "~/utils/status-tone-colors";
import { AuditAssetStatusBadge } from "./audit-asset-status-badge";

/** The badge's background colour, as the Badge renders it. */
function backgroundOf(text: string): string {
  const badge = screen.getByText(text).closest("span[style]") as HTMLElement;
  return badge.style.backgroundColor.toUpperCase();
}

describe("AuditAssetStatusBadge", () => {
  it("shows Counted short in the warning tone, not Found's", () => {
    render(<AuditAssetStatusBadge status={AUDIT_RESULT_LABELS.countedShort} />);
    expect(screen.getByText("Counted short")).toBeInTheDocument();
    expect(backgroundOf("Counted short")).toBe(
      toneBadgeColors("warning").bg.toUpperCase()
    );
    expect(backgroundOf("Counted short")).not.toBe(
      toneBadgeColors("success").bg.toUpperCase()
    );
  });

  it("keeps Found in the success tone", () => {
    render(<AuditAssetStatusBadge status={AUDIT_ASSET_STATUS_LABELS.FOUND} />);
    expect(backgroundOf("Found")).toBe(
      toneBadgeColors("success").bg.toUpperCase()
    );
  });

  it("shows Not counted in the neutral tone", () => {
    render(<AuditAssetStatusBadge status={AUDIT_RESULT_LABELS.notCounted} />);
    expect(backgroundOf("Not counted")).toBe(
      toneBadgeColors("neutral").bg.toUpperCase()
    );
  });
});
