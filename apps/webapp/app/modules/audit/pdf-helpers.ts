import type {
  Asset,
  Location,
  Category,
  Organization,
  Prisma,
  AuditImage,
  AuditNote,
  AuditAssetStatus,
} from "@prisma/client";
import { db } from "~/database/db.server";
import type { ResolvableAssetModelImage } from "~/modules/asset/image-resolution";
import { ASSET_MODEL_IMAGE_SELECT } from "~/modules/asset/image-select";
import type { ResolvedDisplayCode } from "~/modules/barcode/display";
import {
  QR_CODES_ORDER_BY,
  resolveDisplayCode,
} from "~/modules/barcode/display";
import type { PdfCodeImage } from "~/modules/barcode/pdf-code-image";
import { buildPdfCodeImageMap } from "~/modules/barcode/pdf-code-image.server";
import { rethrowIfClientError, ShelfError } from "~/utils/error";
import type { UserNameFields } from "~/utils/user";
import { auditResultLines, withoutScopeCustodian } from "./quantity";
import type { AuditLineCounts } from "./quantity";
import { getPrimaryLocation } from "../asset/utils";

/**
 * Extended Asset type with audit-specific data for PDF generation
 */
export interface AssetWithAuditStatus extends Asset {
  category: Pick<Category, "id" | "name" | "color"> | null;
  location: Pick<Location, "name"> | null;
  /** Cover image of the asset's model, printed when the asset has no image of
   * its own. See `~/modules/asset/image-resolution`. */
  assetModel: ResolvableAssetModelImage;
  // Audit-specific data: expected flag and current status
  auditData: {
    expected: boolean;
    auditStatus: AuditAssetStatus | null;
    /** Units expected and counted; both null for an individual asset. */
    expectedQuantity: number | null;
    foundQuantity: number | null;
  };
}

/**
 * Complete data structure for audit PDF generation
 * Contains all information needed to render the audit receipt
 */
export interface AuditPdfDbResult {
  // Audit session with creator and assignees
  session: Prisma.AuditSessionGetPayload<{
    include: {
      createdBy: {
        select: {
          firstName: true;
          lastName: true;
          displayName: true;
          email: true;
          profilePicture: true;
        };
      };
      assignments: {
        include: {
          user: {
            select: {
              id: true;
              firstName: true;
              lastName: true;
              displayName: true;
              email: true;
              profilePicture: true;
            };
          };
        };
      };
    };
  }>;
  // Assets with audit status and metadata
  assets: AssetWithAuditStatus[];
  /**
   * The audit's line counts (`auditResultLines`): an open audit's from
   * `assets` itself, the rows it splits and prints; a completed audit's from
   * its counters, the lines it was completed with, which an asset deleted
   * since still counts though its row is gone.
   */
  lineCounts: AuditLineCounts;
  // Organization details for header
  organization: Pick<
    Organization,
    | "id"
    | "name"
    | "imageId"
    | "currency"
    | "updatedAt"
    // Read by `resolveDisplayCode` when building `assetIdToDisplayCodeMap`.
    | "qrIdDisplayPreference"
    | "barcodesEnabled"
    // Whether the sheet prints the code pictures at all.
    | "showQrCodesOnPdfs"
  >;
  /**
   * The picture printed for each row's code, keyed by `Asset.id`, with where
   * it prints (the Code cell or a full-width line under the row). It is a
   * picture of the code in `assetIdToDisplayCodeMap`: an SVG of the barcode
   * when that code is one, otherwise the Shelf QR. An asset with no entry
   * prints its code as text only. Built by `buildPdfCodeImageMap`.
   */
  assetIdToCodeImageMap: Record<string, PdfCodeImage>;
  /**
   * The code to PRINT in each row's Code cell, the same one the workspace's
   * on-screen asset lists show: the QR id, the SAM id, or a barcode value,
   * with a per-asset override winning over the workspace preference. Keyed by
   * `Asset.id`.
   */
  assetIdToDisplayCodeMap: Record<string, ResolvedDisplayCode>;
  // Images not linked to specific assets
  generalImages: AuditImage[];
  // Images linked to specific assets (grouped by auditAssetId)
  assetImages: (AuditImage & {
    auditAsset: {
      asset: {
        id: string;
        title: string;
      };
    } | null;
  })[];
  /**
   * What people OBSERVED — every COMMENT note, uncapped.
   *
   * Kept separate from `activityNotes` because they answer different
   * questions and only one of them is safe to truncate. A condition note is
   * the reason the audit was worth doing ("scuff on the left arm, still
   * usable"); dropping one silently removes evidence from the record this
   * PDF exists to be. Carries its asset so the receipt can group a note with
   * the photos of the same asset.
   */
  conditionNotes: (AuditNote & {
    user: (UserNameFields & { email: string }) | null;
    auditAsset: { asset: { id: string; title: string } | null } | null;
  })[];
  // Recent system activity (UPDATE rows only, limited to 15)
  activityNotes: (AuditNote & {
    user: (UserNameFields & { email: string }) | null;
  })[];
  // Formatted created date string (user's local timezone)
  from?: string;
  // Formatted completed date string (user's local timezone)
  to?: string;
}

/**
 * Fetches all data needed to generate an audit receipt PDF.
 * Includes audit session, assets, images, activity notes, and code pictures.
 *
 * @param auditSessionId - ID of the audit session
 * @param organizationId - Organization owning the audit
 * @param userId - Current user ID (for permission checks)
 * @param assignedOnly - The caller sees only audits assigned to them
 * @param _request - HTTP request (unused but kept for API consistency)
 * @returns Complete audit data for PDF generation
 * @throws {ShelfError} If audit not found or permission denied
 */
export async function fetchAllAuditPdfRelatedData(
  auditSessionId: string,
  organizationId: string,
  userId: string,
  assignedOnly: boolean,
  _request: Request
): Promise<AuditPdfDbResult> {
  try {
    // The session (its completion state) and the audit's rows come from one
    // RepeatableRead snapshot, so a completion committing between two reads
    // cannot pair MISSING rows with an open audit's labels.
    const [session, auditAssets] = await db.$transaction(
      [
        db.auditSession.findUnique({
          where: {
            id: auditSessionId,
            organizationId,
          },
          include: {
            createdBy: {
              select: {
                firstName: true,
                lastName: true,
                displayName: true,
                email: true,
                profilePicture: true,
              },
            },
            assignments: {
              include: {
                user: {
                  select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    displayName: true,
                    email: true,
                    profilePicture: true,
                  },
                },
              },
            },
          },
        }),
        db.auditAsset.findMany({
          // Scoped to the workspace too: this read runs in the same batch as
          // the session's, before the 404 and assignee checks below.
          where: { auditSessionId, auditSession: { organizationId } },
          select: {
            assetId: true,
            expected: true,
            status: true,
            expectedQuantity: true,
            foundQuantity: true,
          },
        }),
      ],
      { isolationLevel: "RepeatableRead" }
    );

    if (!session) {
      throw new ShelfError({
        cause: null,
        message: "Audit session not found",
        status: 404,
        label: "Audit",
        shouldBeCaptured: false,
      });
    }

    // Callers limited to assigned audits may only print audits they're assigned to
    if (assignedOnly) {
      const isAssignee = session.assignments.some(
        (assignment) => assignment.user.id === userId
      );

      if (!isAssignee) {
        throw new ShelfError({
          cause: null,
          title: "Unauthorized",
          message: "You don't have permission to view this audit",
          status: 403,
          label: "Audit",
          shouldBeCaptured: false,
        });
      }
    }

    const assetIds = auditAssets.map((aa) => aa.assetId);

    // Create lookup map for audit status data (expected flag + current status)
    const auditStatusMap = new Map(
      auditAssets.map((aa) => [
        aa.assetId,
        {
          expected: aa.expected,
          auditStatus: aa.status,
          expectedQuantity: aa.expectedQuantity,
          foundQuantity: aa.foundQuantity,
        },
      ])
    );

    // Fetch all images for this audit with asset relationship
    const images = await db.auditImage.findMany({
      where: { auditSessionId },
      include: {
        auditAsset: {
          select: {
            id: true,
            asset: {
              select: {
                id: true,
                title: true,
              },
            },
          },
        },
      },
      orderBy: { createdAt: "asc" },
    });

    // Split images into general and asset-specific groups
    const generalImages = images.filter((img) => img.auditAssetId === null);
    const assetImages = images.filter((img) => img.auditAssetId !== null);

    // `AuditNote` holds two unrelated things and they must not share a query.
    //
    // COMMENT rows are what a person typed about the condition of an asset.
    // UPDATE rows are the system trail ("X started this audit"), written as
    // Markdoc source. Reading both with one `take: 15` meant the trail — which
    // grows with every scan — crowded the observations out of the receipt, and
    // anything past the fifteenth was dropped without a word. On any audit
    // larger than a handful of assets the condition notes lost that race.
    const [conditionNotes, activityNotes] = await Promise.all([
      // Uncapped, and oldest first: this reads as a report, not a feed.
      db.auditNote.findMany({
        where: { auditSessionId, type: "COMMENT" },
        include: {
          user: {
            select: {
              firstName: true,
              lastName: true,
              displayName: true,
              email: true,
            },
          },
          // why: lets the receipt put a note and the photos of the same asset
          // in one place, instead of two sections the reader has to join up.
          auditAsset: {
            select: { asset: { select: { id: true, title: true } } },
          },
        },
        orderBy: { createdAt: "asc" },
      }),
      db.auditNote.findMany({
        where: { auditSessionId, type: "UPDATE" },
        include: {
          user: {
            select: {
              firstName: true,
              lastName: true,
              displayName: true,
              email: true,
            },
          },
        },
        orderBy: { createdAt: "desc" },
        take: 15,
      }),
    ]);

    // Fetch assets and organization details in parallel for efficiency
    const [assets, organization] = await Promise.all([
      assetIds.length > 0
        ? db.asset.findMany({
            // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: audit receipt prints every asset in the audit, archived ones included
            where: {
              id: { in: assetIds },
              organizationId,
            },
            include: {
              // Model cover image for assets with no image of their own, so the
              // receipt prints the same image cascade as every web surface.
              ...ASSET_MODEL_IMAGE_SELECT,
              category: {
                select: {
                  id: true,
                  name: true,
                  color: true,
                },
              },
              assetLocations: {
                select: {
                  location: {
                    select: {
                      name: true,
                    },
                  },
                },
              },
              // why: out of this rule: `getQrCodeMaps` renders the image from
              // `Qr.version`/`errorCorrection`, so the tight select cannot be
              // used. Ordered so the QR picture and the QR id printed under it
              // are the same first code on every print.
              qrCodes: { orderBy: QR_CODES_ORDER_BY },
              // Feeds `resolveDisplayCode` so a barcode-preference workspace
              // gets its barcode value printed instead of the QR id.
              barcodes: { select: { id: true, type: true, value: true } },
            },
          })
        : Promise.resolve([]),
      db.organization.findUnique({
        where: { id: organizationId },
        select: {
          id: true,
          name: true,
          imageId: true,
          currency: true,
          updatedAt: true,
          // Which code the workspace wants printed, and whether its picture is
          // printed at all.
          qrIdDisplayPreference: true,
          barcodesEnabled: true,
          showQrCodesOnPdfs: true,
        },
      }),
    ]);

    if (!organization) {
      throw new ShelfError({
        cause: null,
        message: "Organization not found",
        status: 404,
        label: "Organization",
      });
    }

    // Merge audit status data into each asset, dropping the fetch-only
    // relations as we go: the code relations feed the two maps below, off the
    // raw rows, and `assetLocations` is reduced to `location` here. None of
    // them is read off a receipt row, so carrying them would only enlarge the
    // JSON the browser downloads. `getPrimaryLocation` reads the RAW row,
    // which still has `assetLocations`.
    const assetsWithAuditStatus: AssetWithAuditStatus[] = assets.map((raw) => {
      const {
        qrCodes: _qrCodes,
        barcodes: _barcodes,
        assetLocations: _assetLocations,
        ...asset
      } = raw;

      return {
        ...asset,
        location: getPrimaryLocation(raw),
        auditData: auditStatusMap.get(raw.id) || {
          expected: false,
          auditStatus: null,
          expectedQuantity: null,
          foundQuantity: null,
        },
      };
    });

    // Resolve off the raw rows, which still carry `qrCodes` and `barcodes`.
    // `assetsWithAuditStatus` is typed as a plain `Asset`, which declares
    // neither, and every field on the resolver's entity type is optional, so
    // resolving from it would still compile on the day those relations stop
    // coming through.
    const assetIdToDisplayCodeMap: Record<string, ResolvedDisplayCode> =
      Object.fromEntries(
        assets.map((asset) => [
          asset.id,
          resolveDisplayCode({
            entity: asset,
            organization,
            entityKind: "asset",
          }),
        ])
      );

    // A picture per asset, drawn only when the receipt will print them. A
    // workspace with code pictures turned off renders nothing from this map, so
    // drawing it would cost an encode per asset and put a data URL per asset in
    // the response that nothing reads. The renderer treats a missing entry as
    // "text only", so an empty map needs no handling of its own.
    const assetIdToCodeImageMap = organization.showQrCodesOnPdfs
      ? await buildPdfCodeImageMap({
          assets,
          displayCodes: assetIdToDisplayCodeMap,
          userId,
          organizationId,
        })
      : {};

    return {
      session: withoutScopeCustodian(session),
      assets: assetsWithAuditStatus,
      // An open audit counts the printed rows, the same list the receipt
      // splits, so an asset deleted after the rows were read leaves both. A
      // completed audit keeps the lines it was completed with, its counters
      // (`auditResultLines`).
      lineCounts: auditResultLines({
        session,
        rows: assetsWithAuditStatus.map(({ auditData }) => ({
          expected: auditData.expected,
          status: auditData.auditStatus,
        })),
      }),
      organization,
      assetIdToCodeImageMap,
      assetIdToDisplayCodeMap,
      generalImages,
      assetImages,
      conditionNotes,
      activityNotes,
    };
  } catch (cause) {
    // A refusal raised above — not found, or not assigned — already carries
    // the status the caller should see. Only a genuine fault becomes a 500.
    rethrowIfClientError(cause);
    throw new ShelfError({
      cause,
      message: "Error fetching audit data for PDF",
      status: 500,
      label: "Audit",
    });
  }
}
