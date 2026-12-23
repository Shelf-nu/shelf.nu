import {
  AUDIT_ASSET_STATUS_LABELS,
  AUDIT_RESULT_LABELS,
  AUDIT_UNASSIGNED_LABELS,
  auditAssetStatusLabel,
  isAuditCompleted,
} from "@shelf/labels";
import { describe, expect, it } from "vitest";
import { STAT_FILTERS } from "~/components/audit/audit-statistics";

import {
  rolesWhere,
  type OrganizationRole,
} from "~/utils/permissions/role-access";
import {
  auditStatusFilterOptions,
  getAuditFilterMetadata,
  getAuditStatusLabel,
  type AuditFilterType,
} from "./audit-filter-utils";

describe("audit filter utils", () => {
  describe("getAuditFilterMetadata", () => {
    it("empties FULLY_FOUND as plain Found for an audit without quantities", () => {
      expect(getAuditFilterMetadata("FULLY_FOUND", false, false)).toEqual({
        label: "Found Assets",
        emptyState: getAuditFilterMetadata("FOUND", false, false).emptyState,
      });
      expect(
        getAuditFilterMetadata("FULLY_FOUND", false, true).emptyState.title
      ).toBe("No assets found in full");
    });

    it("reads FOUND as plain Found Assets for an audit without quantities", () => {
      expect(getAuditFilterMetadata("FOUND", false, false).label).toBe(
        "Found Assets"
      );
      expect(getAuditFilterMetadata("FOUND", false, true).label).toBe(
        "Found Assets (any count)"
      );
    });

    it("returns correct metadata for ALL filter", () => {
      const metadata = getAuditFilterMetadata("ALL");

      expect(metadata).toEqual({
        label: "All Assets",
        emptyState: {
          title: "No assets",
          text: "This audit has no assets.",
        },
      });
    });

    it("returns correct metadata for EXPECTED filter", () => {
      const metadata = getAuditFilterMetadata("EXPECTED");

      expect(metadata).toEqual({
        label: "Expected Assets",
        emptyState: {
          title: "No expected assets",
          text: "This audit has no assets assigned to it.",
        },
      });
    });

    it("returns correct metadata for FOUND filter", () => {
      const metadata = getAuditFilterMetadata("FOUND");

      expect(metadata).toEqual({
        label: "Found Assets (any count)",
        emptyState: {
          title: "No found assets",
          text: "No assets have been scanned yet. Start scanning to see found assets here.",
        },
      });
    });

    it("returns correct metadata for MISSING filter on a completed audit", () => {
      // why: the MISSING filter only means "missing" once the audit is closed.
      // The open-audit wording is covered in its own describe block below.
      const metadata = getAuditFilterMetadata("MISSING", true);

      expect(metadata).toEqual({
        label: "Missing Assets",
        emptyState: {
          title: "No missing assets",
          text: "All expected assets have been found. Great job!",
        },
      });
    });

    it("returns correct metadata for UNEXPECTED filter", () => {
      const metadata = getAuditFilterMetadata("UNEXPECTED");

      expect(metadata).toEqual({
        label: "Unexpected Assets",
        emptyState: {
          title: "No unexpected assets",
          text: "No unexpected assets were scanned during this audit.",
        },
      });
    });

    it("defaults to ALL when null is provided", () => {
      const metadata = getAuditFilterMetadata(null);

      expect(metadata).toEqual({
        label: "All Assets",
        emptyState: {
          title: "No assets",
          text: "This audit has no assets.",
        },
      });
    });

    it("falls back to ALL metadata for invalid filter type", () => {
      const metadata = getAuditFilterMetadata(
        "INVALID_TYPE" as AuditFilterType
      );

      expect(metadata).toEqual({
        label: "All Assets",
        emptyState: {
          title: "No assets",
          text: "This audit has no assets.",
        },
      });
    });
  });

  describe("getAuditStatusLabel", () => {
    describe("on active/pending audit (isAuditCompleted = false)", () => {
      it("returns Not scanned when audit data is null", () => {
        const status = getAuditStatusLabel(null);
        expect(status).toBe(AUDIT_ASSET_STATUS_LABELS.PENDING);
      });

      it("returns Found for expected asset that was scanned", () => {
        const status = getAuditStatusLabel({
          expected: true,
          auditStatus: "FOUND",
        });
        expect(status).toBe(AUDIT_ASSET_STATUS_LABELS.FOUND);
      });

      it("reads a located pool as the statistics split it", () => {
        const pool = (foundQuantity: number | null) =>
          getAuditStatusLabel({
            expected: true,
            auditStatus: "FOUND",
            expectedQuantity: 2,
            foundQuantity,
          });
        expect(pool(0)).toBe(AUDIT_RESULT_LABELS.countedShort);
        expect(pool(1)).toBe(AUDIT_RESULT_LABELS.countedShort);
        expect(pool(2)).toBe(AUDIT_ASSET_STATUS_LABELS.FOUND);
        expect(pool(3)).toBe(AUDIT_ASSET_STATUS_LABELS.FOUND);
        expect(pool(null)).toBe(AUDIT_RESULT_LABELS.notCounted);
        // An individual asset carries no counts: found.
        expect(
          getAuditStatusLabel({
            expected: true,
            auditStatus: "FOUND",
            expectedQuantity: null,
            foundQuantity: null,
          })
        ).toBe(AUDIT_ASSET_STATUS_LABELS.FOUND);
      });

      it("returns Missing for expected asset that wasn't scanned", () => {
        const status = getAuditStatusLabel({
          expected: true,
          auditStatus: "MISSING",
        });
        expect(status).toBe(AUDIT_ASSET_STATUS_LABELS.MISSING);
      });

      it("returns Unexpected for non-expected asset that was scanned", () => {
        const status = getAuditStatusLabel({
          expected: false,
          auditStatus: "UNEXPECTED",
        });
        expect(status).toBe(AUDIT_ASSET_STATUS_LABELS.UNEXPECTED);
      });

      it("returns Not scanned for expected asset with PENDING status", () => {
        const status = getAuditStatusLabel({
          expected: true,
          auditStatus: "PENDING",
        });
        expect(status).toBe(AUDIT_ASSET_STATUS_LABELS.PENDING);
      });

      it("returns Not scanned for edge case of non-expected FOUND", () => {
        // Edge case: asset marked as found but not expected
        // This shouldn't happen in practice, but tests defensive behavior
        const status = getAuditStatusLabel({
          expected: false,
          auditStatus: "FOUND",
        });
        expect(status).toBe(AUDIT_ASSET_STATUS_LABELS.PENDING);
      });

      it("returns Not scanned for edge case of non-expected MISSING", () => {
        // Edge case: asset marked as missing but not expected
        // This shouldn't happen in practice, but tests defensive behavior
        const status = getAuditStatusLabel({
          expected: false,
          auditStatus: "MISSING",
        });
        expect(status).toBe(AUDIT_ASSET_STATUS_LABELS.PENDING);
      });
    });

    describe("on completed audit (isAuditCompleted = true)", () => {
      it("returns Missing when audit data is null", () => {
        const status = getAuditStatusLabel(null, true);
        expect(status).toBe(AUDIT_ASSET_STATUS_LABELS.MISSING);
      });

      it("returns Found for expected asset that was scanned", () => {
        const status = getAuditStatusLabel(
          {
            expected: true,
            auditStatus: "FOUND",
          },
          true
        );
        expect(status).toBe(AUDIT_ASSET_STATUS_LABELS.FOUND);
      });

      it("returns Missing for expected asset with PENDING status", () => {
        // Assets that weren't scanned during the audit are Missing in completed audits
        const status = getAuditStatusLabel(
          {
            expected: true,
            auditStatus: "PENDING",
          },
          true
        );
        expect(status).toBe(AUDIT_ASSET_STATUS_LABELS.MISSING);
      });

      it("returns Missing for expected asset with MISSING status", () => {
        const status = getAuditStatusLabel(
          {
            expected: true,
            auditStatus: "MISSING",
          },
          true
        );
        expect(status).toBe(AUDIT_ASSET_STATUS_LABELS.MISSING);
      });

      it("returns Unexpected for non-expected asset that was scanned", () => {
        const status = getAuditStatusLabel(
          {
            expected: false,
            auditStatus: "UNEXPECTED",
          },
          true
        );
        expect(status).toBe(AUDIT_ASSET_STATUS_LABELS.UNEXPECTED);
      });
    });
  });
});

describe("isAuditCompleted (shared with the companion app)", () => {
  /**
   * Minimal stand-in for an audit session row. Built through a helper rather
   * than passed as an inline literal so the cases can carry the `status` that
   * makes them meaningful without tripping excess-property checking.
   */
  const auditSession = (session: {
    status: string;
    completedAt: Date | string | null;
  }) => session;

  // why: every audit label in both apps hangs off this one boolean, and the
  // whole point is that it reads `completedAt` and NOT `status`. Nothing else
  // in the suite pins that — `auditAssetStatusLabel` is handed the flag
  // already computed — so "simplifying" this back to a status check used to be
  // a fully-green change. These cases are the ones that would break.
  it("is false for an audit that is still running", () => {
    expect(
      isAuditCompleted(auditSession({ status: "ACTIVE", completedAt: null }))
    ).toBe(false);
  });

  it("is true once the audit has been completed", () => {
    expect(
      isAuditCompleted(
        auditSession({ status: "COMPLETED", completedAt: new Date() })
      )
    ).toBe(true);
  });

  it("stays true after a completed audit is ARCHIVED", () => {
    // Archiving rewrites status to ARCHIVED but keeps `completedAt` and the
    // finalised counts. A `status === "COMPLETED"` check flips to false here
    // and relabels genuinely missing assets as "Not scanned".
    expect(
      isAuditCompleted(
        auditSession({ status: "ARCHIVED", completedAt: new Date() })
      )
    ).toBe(true);
  });

  it("stays false after a CANCELLED audit is ARCHIVED", () => {
    // The mirror case: archived, but never concluded, so its unscanned assets
    // must keep the open-audit wording.
    expect(
      isAuditCompleted(auditSession({ status: "ARCHIVED", completedAt: null }))
    ).toBe(false);
  });

  it("accepts the ISO string the companion receives over JSON", () => {
    expect(
      isAuditCompleted(
        auditSession({
          status: "COMPLETED",
          completedAt: "2026-08-17T10:00:00.000Z",
        })
      )
    ).toBe(true);
  });

  it("is false for a missing or absent audit", () => {
    expect(isAuditCompleted(null)).toBe(false);
    expect(isAuditCompleted(undefined)).toBe(false);
    expect(isAuditCompleted({})).toBe(false);
  });
});

describe("auditAssetStatusLabel (shared with the companion app)", () => {
  it("calls an unscanned asset 'Not scanned' while the audit is still open", () => {
    // why: `missingAssetCount` is seeded with the full expected count at
    // creation, so labelling it "Missing" told users a brand-new audit had
    // already lost every asset. Nothing is missing until the audit closes.
    expect(auditAssetStatusLabel("PENDING", false)).toBe("Not scanned");
  });

  it("calls an unscanned asset 'Missing' once the audit is completed", () => {
    expect(auditAssetStatusLabel("PENDING", true)).toBe("Missing");
  });

  it("leaves resolved statuses untouched in both states", () => {
    for (const completed of [false, true]) {
      expect(auditAssetStatusLabel("FOUND", completed)).toBe("Found");
      expect(auditAssetStatusLabel("MISSING", completed)).toBe("Missing");
      expect(auditAssetStatusLabel("UNEXPECTED", completed)).toBe("Unexpected");
    }
  });
});

describe("getAuditFilterMetadata — MISSING heading follows the audit state", () => {
  it("reads 'Not scanned Assets' while the audit is still open", () => {
    // why: this list is reached by clicking the statistics tile, which reads
    // "Not scanned" on an open audit. A "Missing Assets" heading would
    // contradict the control the user just clicked.
    const metadata = getAuditFilterMetadata("MISSING", false);
    expect(metadata.label).toBe("Not scanned Assets");
    expect(metadata.emptyState.title).toBe("Nothing left to scan");
  });

  it("reads 'Missing Assets' once the audit is completed", () => {
    const metadata = getAuditFilterMetadata("MISSING", true);
    expect(metadata.label).toBe("Missing Assets");
  });

  it("leaves the other filters alone in both states", () => {
    for (const completed of [false, true]) {
      expect(getAuditFilterMetadata("FOUND", completed).label).toBe(
        "Found Assets (any count)"
      );
      expect(getAuditFilterMetadata("EXPECTED", completed).label).toBe(
        "Expected Assets"
      );
      expect(getAuditFilterMetadata("ALL", completed).label).toBe("All Assets");
    }
  });
});

describe("AUDIT_UNASSIGNED_LABELS (shared with the companion app)", () => {
  // The three registers must agree on who may scan an audit nobody is assigned
  // to, and that set comes from the role policy: every role whose audits scope
  // is "all" passes requireAuditAssignee. A role added to that set must be
  // named in every register, on the web and on the phone alike.
  const registers = Object.entries(AUDIT_UNASSIGNED_LABELS);

  /** How each role is named in the label copy. */
  const ROLE_WORD: Record<OrganizationRole, string> = {
    OWNER: "owner",
    ADMIN: "admin",
    MANAGER: "manager",
    SELF_SERVICE: "self service",
    BASE: "base",
  };

  it("names every role that may scan an unassigned audit in every register", () => {
    const permitted = rolesWhere((policy) => policy.audits.scope === "all");
    expect(permitted.length).toBeGreaterThan(0);
    for (const [name, text] of registers) {
      const labelled = `${name}: ${text.toLowerCase()}`;
      for (const role of permitted) {
        expect(labelled).toContain(ROLE_WORD[role]);
      }
    }
  });

  it("keeps each register in its own voice", () => {
    // Sharing the FACTS does not mean sharing the phrasing: SHORT is a card
    // meta line, A11Y is spliced into a comma-joined spoken sentence, and
    // DETAIL is a tooltip. Collapsing them into one string would regress the
    // announcement into reading a "·" aloud.
    expect(AUDIT_UNASSIGNED_LABELS.SHORT).toContain("·");
    expect(AUDIT_UNASSIGNED_LABELS.A11Y).not.toContain("·");
    expect(AUDIT_UNASSIGNED_LABELS.A11Y).toBe(
      AUDIT_UNASSIGNED_LABELS.A11Y.toLowerCase()
    );
    expect(AUDIT_UNASSIGNED_LABELS.DETAIL).toMatch(/\.$/);
  });
});

describe("getAuditFilterMetadata, the split of the located lines", () => {
  it.each([
    ["FULLY_FOUND", "Found Assets"],
    ["COUNTED_SHORT", "Counted short Assets"],
    ["NOT_COUNTED", "Not counted Assets"],
  ] as const)("heads the %s list as %s", (filter, label) => {
    expect(getAuditFilterMetadata(filter).label).toBe(label);
    expect(getAuditFilterMetadata(filter).emptyState.title).toBeTruthy();
  });
});

describe("auditStatusFilterOptions", () => {
  it("offers plain Found and no split for an audit without quantity-tracked assets", () => {
    expect(auditStatusFilterOptions(false, { hasQuantities: false })).toEqual({
      EXPECTED: "Expected",
      FOUND: "Found",
      MISSING: "Not scanned",
      UNEXPECTED: "Unexpected",
    });
  });

  it("shows Found once for a link to the fully found list of an audit without quantities", () => {
    const options = auditStatusFilterOptions(false, {
      hasQuantities: false,
      currentFilter: "FULLY_FOUND",
    });
    expect(options).toEqual({
      EXPECTED: "Expected",
      FULLY_FOUND: "Found",
      MISSING: "Not scanned",
      UNEXPECTED: "Unexpected",
    });
    expect(
      Object.values(options).filter((label) => label === "Found")
    ).toHaveLength(1);
  });

  it("offers plain Found for a link to it on an audit without quantities", () => {
    expect(
      auditStatusFilterOptions(false, {
        hasQuantities: false,
        currentFilter: "FOUND",
      })
    ).toEqual({
      EXPECTED: "Expected",
      FOUND: "Found",
      MISSING: "Not scanned",
      UNEXPECTED: "Unexpected",
    });
  });

  it("keeps a split filter a link already applies, so the control names the list", () => {
    expect(
      auditStatusFilterOptions(false, {
        hasQuantities: false,
        currentFilter: "COUNTED_SHORT",
      })
    ).toMatchObject({ COUNTED_SHORT: "Counted short", FOUND: "Found" });
    expect(
      auditStatusFilterOptions(false, {
        hasQuantities: false,
        currentFilter: "COUNTED_SHORT",
      })
    ).not.toHaveProperty("NOT_COUNTED");
  });

  it("offers every statistics card's filter, so the control names the list on screen", () => {
    expect(auditStatusFilterOptions(false)).toEqual({
      EXPECTED: "Expected",
      FULLY_FOUND: "Found",
      COUNTED_SHORT: "Counted short",
      NOT_COUNTED: "Not counted",
      FOUND: "Found (any count)",
      MISSING: "Not scanned",
      UNEXPECTED: "Unexpected",
    });
    for (const filter of Object.values(STAT_FILTERS)) {
      expect(Object.keys(auditStatusFilterOptions(false))).toContain(filter);
    }
  });

  it("names unlocated lines Missing once the audit is completed", () => {
    expect(auditStatusFilterOptions(true).MISSING).toBe("Missing");
  });
});
