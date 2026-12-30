import type { AuditSummary } from "../audit-result";
import type {
  DateFormatPreference,
  TimeFormatPreference,
  WeekStartPreference,
} from "@shelf/datetime";
import type { BarcodeType } from "@shelf/barcodes";
import type { AuditPhotoCaptureSource } from "@shelf/labels";
import type { FieldLinkTitles } from "@shelf/links";
import type {
  BookingSourcePart,
  CustodySourceEntry,
  CustodySourceOption,
} from "@shelf/quantity-control";
import type { NotificationPreferences } from "../push/preferences";

// ── Types ──────────────────────────────────────────────

export type Organization = {
  id: string;
  name: string;
  type: string;
  roles: string[];
  barcodesEnabled: boolean;
  /**
   * Canonical "can use Audits" capability from `/api/mobile/me`
   * (server-side `canUseAudits`: the paid add-on flag, OR always true when
   * premium gating is disabled). Premium-aware so client gating matches
   * the server. When false the companion hides Audits entry points and
   * every mobile audit endpoint returns 403.
   */
  auditsEnabled: boolean;
  /**
   * ISO currency code for the workspace. Absent on servers older than the
   * field, so callers fall back rather than rendering an empty prefix.
   */
  currency?: string;
  /**
   * The workspace's visibility toggles for restricted roles, from
   * `/api/mobile/me`. Each widens what one role may SEE (bookings or custody),
   * never what it may change. Absent on servers older than this field; the app
   * then reads them as `false`, which only ever under-offers.
   */
  selfServiceCanSeeBookings?: boolean;
  baseUserCanSeeBookings?: boolean;
  selfServiceCanSeeCustody?: boolean;
  baseUserCanSeeCustody?: boolean;
  /**
   * Owner-only permission switch from `/api/mobile/me`: when true, Managers may
   * add and edit assets and kits, update locations and link codes. Pass the
   * organization to `userHasPermission` so entry points follow it. Absent on
   * older servers; read as `false`, which only ever under-offers.
   */
  managersCanEditAssets?: boolean;
  /**
   * From `/api/mobile/me`: `true` when the mobile API refuses requests in this
   * workspace (a lapsed Team plan, or switched off by a Shelf admin). Absent on
   * older servers, which refuse nothing; read it through `isWorkspaceInactive`.
   */
  inactive?: boolean;
  /** Why the workspace is inactive, or `null` when it is active. */
  inactiveReason?: "lapsed" | "disabled" | null;
  /** The server's text for an inactive workspace, or `null` when it is active. */
  inactiveMessage?: string | null;
};

export type MeResponse = {
  user: {
    id: string;
    email: string;
    firstName: string | null;
    lastName: string | null;
    profilePicture: string | null;
    /**
     * The user's date/time format preferences (raw, nullable — an unset column
     * means "not chosen yet"). Resolved on the client via `resolveFormatPrefs`
     * (`@shelf/datetime`) with a device-hint fallback so every date/time in the
     * companion renders in the user's chosen format + timezone. Absent on older
     * servers (pre-format-prefs) — the resolver then falls back to device hints.
     */
    dateFormat?: DateFormatPreference | null;
    timeFormat?: TimeFormatPreference | null;
    weekStart?: WeekStartPreference | null;
    timeZone?: string | null;
  };
  organizations: Organization[];
  /**
   * The workspace the user last chose, when they still belong to it — the
   * server's explicit landing signal. `organizations[0]` already reflects it;
   * this field lets the app distinguish "the server picked for me" from "I
   * chose this on this device". Absent on older servers.
   */
  lastSelectedOrganizationId?: string | null;
};

/**
 * Asset classification mirrored from the server's `AssetType` Prisma enum.
 * - `INDIVIDUAL`      — one row = one physical item (the default; behaves
 *                       exactly as the companion has always rendered).
 * - `QUANTITY_TRACKED` — one row = N fungible units, which can be partly
 *                       available / in custody / checked out at once and held
 *                       by multiple custodians each with a quantity.
 */
export type AssetType = "INDIVIDUAL" | "QUANTITY_TRACKED";

/**
 * Consumption behaviour for QUANTITY_TRACKED assets, mirrored from the
 * server's `ConsumptionType` Prisma enum. `null` for INDIVIDUAL assets.
 */
export type ConsumptionType = "ONE_WAY" | "TWO_WAY";

/**
 * One holder of a QUANTITY_TRACKED asset and the quantity they hold. A single
 * asset row can appear here multiple times (one entry per custodian). Mirrors
 * the server's `MobileAssetResponse.custodyList`.
 */
export type AssetCustodyListEntry = {
  custodian: {
    id: string;
    name: string;
    /**
     * Auth user id linked to this custodian's team-member record; null for
     * non-registered members. Lets the client identify its own row (e.g.
     * self-service users may only release their own custody). Absent on
     * older servers — treat as unknown, not as "someone else".
     */
    userId?: string | null;
  };
  /** Total units held by this custodian (operator-assigned + kit-allocated). */
  quantity: number;
  /**
   * Units releasable via the release-quantity endpoint (operator rows only).
   * `quantity - releasableQuantity` = units held via a kit, which are only
   * released by releasing the kit's own custody. Absent on older servers —
   * fall back to `quantity` (the server still enforces the real cap).
   */
  releasableQuantity?: number;
  /**
   * Where this holder's operator units were taken from, one entry per
   * source: a location, the unplaced units (`locationId` null), or units
   * whose source was never recorded (`unrecorded` true). Kit-held units are
   * not listed. Absent on older servers. The screen shows these only for a
   * pool placed at two or more locations (`AssetDetail.custodySources`).
   */
  sources?: AssetCustodySourceEntry[];
};

/**
 * One source line of a holder's quantity custody (see `sources` above). The
 * shape is shared with the server through `@shelf/quantity-control`.
 */
export type AssetCustodySourceEntry = CustodySourceEntry;

/**
 * One choice of the "From location" picker: a location the pool is placed
 * at, or "Unplaced" (`locationId` null). Shared with the server through
 * `@shelf/quantity-control`.
 */
export type { CustodySourceOption };

/**
 * Where a pool's units can be taken from. `multiSource` is true only for a
 * pool placed at two or more locations; the app then asks "From location"
 * when custody is assigned and shows per-source lines on each holder.
 * Absent on older servers and null for INDIVIDUAL assets.
 */
export type AssetCustodySources = {
  multiSource: boolean;
  options: CustodySourceOption[];
};

/**
 * Quantity-tracking fields shared by the list-item and detail asset shapes.
 *
 * All fields are OPTIONAL: a server that predates the quantity feature simply
 * omits them, so consumers MUST guard on `type === "QUANTITY_TRACKED"` AND the
 * presence of each field before reading it. INDIVIDUAL assets carry
 * `type: "INDIVIDUAL"` with null quantity columns and render unchanged.
 */
export type AssetQuantityFields = {
  /** Asset classification. Absent on pre-quantity servers. */
  type?: AssetType;
  /** Total units for a QUANTITY_TRACKED asset; null for INDIVIDUAL. */
  quantity?: number | null;
  /** Reorder threshold for a QUANTITY_TRACKED asset; null for INDIVIDUAL. */
  minQuantity?: number | null;
  /** Display unit (e.g. "pcs", "boxes", "liters"); null when unset. */
  unitOfMeasure?: string | null;
  /** Consumption behaviour; null for INDIVIDUAL assets. */
  consumptionType?: ConsumptionType | null;
  /**
   * Every holder + the quantity they hold. Emitted on the list endpoint for
   * all assets (empty array when no custody). May be absent on the detail
   * endpoint / pre-quantity servers — consumers fall back to single custody.
   */
  custodyList?: AssetCustodyListEntry[];
};

/**
 * The out-of-service state an asset payload carries. Nothing new may start on
 * an out-of-service asset (custody, bookings, check-out); anything already
 * running can still end.
 *
 * Every field is OPTIONAL on the wire: a server that does not send the state
 * omits all three, and the app then reads the asset as in service (see
 * `isOutOfService` in `@shelf/labels`). Whether the key is present at all is
 * also how the asset list decides that the server knows the state (see
 * `listCarriesOutOfService` in `lib/out-of-service.ts`).
 */
export type AssetOutOfServiceFields = {
  /** When the asset was taken out of service (ISO), `null` while in service. */
  outOfServiceAt?: string | null;
  /** Why it is out of service, `null` while in service. */
  outOfServiceReason?: string | null;
  /**
   * When it is expected back: a bare `YYYY-MM-DD` calendar date, never an
   * instant, so no time zone moves it. `null` when no date was given.
   */
  outOfServiceUntil?: string | null;
};

/**
 * A kit member that is out of service, as kit payloads list them in
 * `outOfServiceAssets` (`shapeMobileKitResponse` and the booking kit picker).
 * Archived members are never listed. Any one refuses the whole kit for
 * custody, bookings and check-out.
 */
export type OutOfServiceKitMember = {
  id: string;
  title: string;
  /** ISO timestamp. */
  outOfServiceAt: string;
  outOfServiceReason: string | null;
  /** A bare `YYYY-MM-DD` calendar date, or null. */
  outOfServiceUntil: string | null;
};

export type AssetListItem = {
  id: string;
  title: string;
  /**
   * Workspace-scoped human ID ("SAM-0017"). Lets a row show WHICH id matched a
   * SAM-ID search instead of identifying itself by title alone. Absent on older
   * servers.
   */
  sequentialId?: string | null;
  /**
   * The identifier this workspace labels its assets with, resolved by the
   * server. Rows show this so an operator can match a printed label by eye;
   * see `AssetDetail["displayCode"]` for the full contract.
   *
   * Absent on older servers, where the row falls back to the SAM ID.
   */
  displayCode?: ResolvedDisplayCode | null;
  status: string;
  mainImage: string | null;
  thumbnailImage: string | null;
  category: { id: string; name: string } | null;
  location: { id: string; name: string } | null;
  /**
   * The kit a list row names, so the reader knows where to go looking. Only
   * INDIVIDUAL assets are capped at one membership — a QUANTITY_TRACKED asset
   * can sit in several kits at once, and this is the one the server treats as
   * primary: the oldest membership, the same kit the web asset index names.
   * Read it together with `kitCount`, which says whether there are others.
   * Absent on an older server, where the row renders without a kit line.
   */
  kit?: { id: string; name: string } | null;
  /**
   * How many kits the asset belongs to in total, so a row showing one of
   * several can say so instead of presenting it as the only one. 0 when the
   * asset is in no kit. Absent on a server that predates the field — treat
   * that as "no others known" and show `kit` on its own, never as 0 kits.
   */
  kitCount?: number;
  custody: { custodian: { id: string; name: string } } | null;
} & AssetQuantityFields &
  AssetOutOfServiceFields;

export type AssetsResponse = {
  assets: AssetListItem[];
  page: number;
  perPage: number;
  totalCount: number;
  totalPages: number;
};

export type AssetNote = {
  id: string;
  content: string;
  type: "COMMENT" | "UPDATE";
  createdAt: string;
  user: {
    firstName: string | null;
    lastName: string | null;
  } | null;
};

/**
 * Per-status quantity slices for a QUANTITY_TRACKED asset, returned only by the
 * detail endpoint. Mirrors the server's `quantityBreakdown` shape (computed by
 * the same `getQuantityData` helper the web badge uses).
 *
 * `null` when the asset is INDIVIDUAL, or when a QUANTITY_TRACKED asset has no
 * custody/booking activity yet (the server's `getQuantityData` null contract).
 * Consumers must handle `null` by falling back to the plain total quantity.
 */
export type AssetQuantityBreakdown = {
  /** Total units. */
  total: number;
  /** Units neither in custody, reserved, nor checked out. */
  available: number;
  /** Units currently held in custody. */
  inCustody: number;
  /** Units reserved by upcoming bookings. */
  reserved: number;
  /** Units checked out on active bookings. */
  checkedOut: number;
  /**
   * Assign cap for the quantity-custody dialog. Mirrors the web overview
   * loader: total - in kits - operator custody - checked out; reservations
   * are deliberately NOT subtracted (they re-validate at their own checkout).
   * Absent on older servers — fall back to `available`, then the plain total.
   */
  custodyAvailable?: number;
};

/**
 * The barcode symbologies Shelf can store on an asset, from `@shelf/barcodes`
 * (which the webapp checks against its `BarcodeType` enum). `ExternalQR` is a 2D
 * code and renders as a QR, the rest are linear barcodes.
 */
export type BarcodeSymbology = BarcodeType;

/** The record an added barcode attaches to: an asset or a kit. */
export type AddBarcodeTarget = { assetId: string } | { kitId: string };

/** Response of `POST /api/mobile/barcodes/add`: the stored barcode. */
export type AddBarcodeResponse = {
  barcode: { id: string; type: BarcodeSymbology; value: string };
};

/**
 * What a resolved display code turned out to be. Adds the two non-barcode
 * identifiers a workspace can prefer to {@link BarcodeSymbology}.
 */
export type CodeDisplayType = "QR_ID" | "SAM_ID" | BarcodeSymbology;

/**
 * A display code as the server resolved it. See `AssetDetail["displayCode"]`
 * for the contract; kits carry the same shape.
 */
export type ResolvedDisplayCode = {
  value: string;
  /**
   * Human label for the type of the code that is SHOWN, e.g. "Code 128". On a
   * fallback this names the Shelf QR shown in the preference's place, never
   * the preference itself — `fallbackNote` is what names that.
   */
  label: string;
  type: CodeDisplayType;
  isFallback: boolean;
  /**
   * One sentence explaining a fallback, worded by the server so it matches the
   * web app ("Your workspace prefers Code 128 but this item has no Code 128.").
   * `null` unless `isFallback`. Absent on older servers, which the app treats
   * as "no note" rather than guessing at the words.
   */
  fallbackNote?: string | null;
};

export type AssetDetail = {
  id: string;
  title: string;
  /**
   * Workspace-scoped human ID ("SAM-0017"); what the scanner accepts as a SAM
   * ID. Absent on older servers — this app build ships before the webapp half
   * reaches every self-hosted deployment.
   */
  sequentialId?: string | null;
  description: string | null;
  status: string;
  mainImage: string | null;
  thumbnailImage: string | null;
  availableToBook: boolean;
  /**
   * When the asset was archived (ISO), `null` while it is active. An archived
   * asset is read-only and cannot be booked; the app badges it "Archived".
   * Absent on servers that predate archiving.
   */
  archivedAt?: string | null;
  valuation: number | null;
  createdAt: string;
  updatedAt: string;
  organizationId: string;
  category: { id: string; name: string; color: string } | null;
  /**
   * Name only — cover images arrive pre-resolved in mainImage/thumbnailImage,
   * and there is no mobile asset-model screen to navigate to. Absent on older
   * servers, and on the quantity-custody / adjust-quantity responses, which are
   * shaped from the canonical mobile asset select rather than the detail one.
   */
  assetModel?: { name: string } | null;
  location: { id: string; name: string } | null;
  custody: {
    createdAt: string;
    custodian: {
      id: string;
      name: string;
      /** The custodian's user; null for a non-registered member. */
      userId?: string | null;
      user: {
        firstName: string | null;
        lastName: string | null;
        email: string;
        profilePicture: string | null;
      } | null;
    };
  } | null;
  /**
   * The booking an INDIVIDUAL asset is checked out on, and who holds the asset
   * through it: the web asset page's "In custody of … via …" card. Everything
   * is resolved server-side, so the screen prints it and derives nothing.
   *
   * - `from`: the booking's start, an ISO instant.
   * - `custodianName`: named as the bookings list names the same booking's
   *   holder; `null` when the booking has no custodian.
   * - `canOpen`: whether this viewer may open the booking. The row is only
   *   tappable when true; the booking screen refuses everyone else.
   *
   * `null` when the asset is not checked out, is quantity-tracked, or the
   * viewer may not see who holds it: that takes custody-view permission,
   * unless the booking is the viewer's own. Absent on older servers — render
   * nothing.
   */
  activeBooking?: {
    id: string;
    name: string;
    from: string;
    custodianName: string | null;
    canOpen: boolean;
  } | null;
  /** `status` is absent on servers that do not send it. */
  kit: { id: string; name: string; status?: string } | null;
  tags: { id: string; name: string }[];
  qrCodes: { id: string }[];
  /**
   * The identifier this workspace labels its assets with, already resolved by
   * the server: a per-asset override first, then the workspace's code
   * preference, then the Shelf QR. The app must not re-derive this — it never
   * receives the workspace preference, and resolving server-side is what lets
   * an installed build follow a preference change with no app release.
   *
   * `isFallback` marks a preference that could not be honoured (the workspace
   * prints Code 128, this asset has none), and `fallbackNote` says so in
   * words, so the screen can explain itself rather than quietly showing a
   * different code.
   *
   * Absent on older servers — treat a missing value as "show the QR".
   */
  displayCode?: ResolvedDisplayCode | null;
  /**
   * Every alternative code on the asset, for the code switcher. Empty for a
   * workspace without the alternative-barcodes add-on — the server withholds
   * the rows rather than relying on the client to hide them.
   */
  barcodes?: { id: string; type: BarcodeSymbology; value: string }[];
  organization: { currency: string };
  notes: AssetNote[];
  customFields: {
    id: string;
    value: any;
    customField: {
      id: string;
      name: string;
      type: string;
      helpText: string | null;
      active: boolean;
      /** Absent on servers older than the Link format. */
      format?: MobileCustomFieldFormat;
    };
  }[];
  /**
   * Page titles and names people gave the links in this asset's values,
   * keyed by custom field id. The server keys them because this app's URL
   * implementation cannot reproduce link keys for every host. A chip whose
   * field has no entry reads what the URL alone says.
   *
   * Mirrors `fieldLinkTitles` of
   * apps/webapp/app/routes/api+/mobile+/assets.$assetId.ts. Absent on older
   * servers.
   */
  fieldLinkTitles?: FieldLinkTitles;
  /**
   * Aggregated per-status quantity slices for QUANTITY_TRACKED assets.
   * Optional + nullable: absent on pre-quantity servers, `null` for INDIVIDUAL
   * assets or QUANTITY_TRACKED assets with no activity. See type docs.
   */
  quantityBreakdown?: AssetQuantityBreakdown | null;
  /**
   * Units free to hand over right now, the figure the web labels "Free now":
   * total minus custody, units in kits and units out. Reservations are NOT
   * subtracted.
   *
   * Mirrors the `freeNow` field of
   * apps/webapp/app/routes/api+/mobile+/assets.$assetId.ts, which reads the
   * availability engine (`getAssetQuantityRows` in
   * apps/webapp/app/modules/asset/quantity-breakdown.server.ts). Sent for every
   * QUANTITY_TRACKED asset, even when `quantityBreakdown` is null; `null` for
   * INDIVIDUAL assets; absent on older servers. See `resolveFreeNowFigure`.
   */
  freeNow?: number | null;
  /**
   * Number of custody holders hidden from the caller for privacy (e.g.
   * self-service users only see their own rows). When > 0 the detail screen
   * shows a muted "+N other(s) hold this asset" row. Absent on older servers.
   */
  custodyListOthersCount?: number;
  /**
   * Full per-row placement breakdown: manual rows first, then kit-driven
   * rows (marked `viaKit`, read-only — they change through the kit). Feeds
   * the detail screen's placements card and seeds the placements editor.
   * Absent on older servers; fall back to the flat `location` field.
   */
  placements?: AssetPlacement[];
  /** Where the pool's units can be taken from; see {@link AssetCustodySources}. */
  custodySources?: AssetCustodySources | null;
  /**
   * Number of AssetLocation placements the asset currently has. Absent on
   * older servers.
   */
  placementCount?: number;
  /**
   * Units placed at the primary location (the per-row AssetLocation.quantity,
   * NOT workspace stock). `null` when the asset is unplaced; absent on older
   * servers.
   */
  locationQuantity?: number | null;
  /**
   * Who took the asset out of service, by display name, for the card's "By"
   * line. `null` while in service and once that member has been removed.
   * Detail only: list payloads never carry it. Absent on older servers.
   */
  outOfServiceByName?: string | null;
} & AssetQuantityFields &
  AssetOutOfServiceFields;

/**
 * One placement row of an asset: where units sit and whether the row is
 * owned by a kit. `quantity` is the per-row AssetLocation.quantity (units
 * placed at that location — NOT workspace stock). Kit-driven rows
 * (`viaKit` set) are read-only in the placements editor: they change
 * through the kit's own flows.
 */
export type AssetPlacement = {
  locationId: string;
  locationName: string;
  quantity: number;
  viaKit: { id: string; name: string } | null;
};

/**
 * Response of the mobile manage-placements endpoint: the refreshed flat
 * `location` plus the committed placement set (manual + kit rows), so the
 * caller can update state without a second round trip.
 */
export type ManagePlacementsResponse = {
  asset: {
    id: string;
    title: string;
    location: { id: string; name: string } | null;
  };
  placements: AssetPlacement[];
};

/**
 * Kit shape returned by the scanner's QR/barcode resolvers. The per-asset
 * statuses power the kit batch blockers ("kit has assets in custody"),
 * mirroring the web scanner drawers.
 */
export type ScannedKit = {
  id: string;
  name: string;
  status: string;
  image: string | null;
  /** Active members: archived ones are not counted. */
  _count: { assets: number };
  /**
   * Archived members, left out of `assets` and `_count`. Absent from servers
   * that predate it, and then read as none.
   */
  archivedAssetCount?: number;
  /** Active members only. */
  assets: { id: string; status: string; availableToBook: boolean }[];
  /**
   * Active members that are out of service. Any one refuses the whole kit for
   * custody and bookings. Absent from a server that does not send the state,
   * and then read as none.
   */
  outOfServiceAssets?: OutOfServiceKitMember[];
};

export type QrResponse = {
  qr: {
    id: string;
    assetId: string | null;
    kitId: string | null;
    organizationId: string | null;
    /**
     * The linked asset. Its quantity fields and holders come from the same
     * server shaper as the asset list; the scan tab's custody modes read them.
     */
    asset:
      | ({
          id: string;
          title: string;
          status: string;
          mainImage: string | null;
          /** Set when the asset belongs to a kit (drives scanner batch blockers) */
          kitId: string | null;
          /** Drives the scan-to-booking "not available to book" blocker */
          availableToBook: boolean;
          /**
           * When the asset was archived (ISO), `null` while active. Drives the
           * scanner's "Archived" badge and its archived blocker. Absent on
           * servers that predate archiving.
           */
          archivedAt?: string | null;
          /**
           * Model this asset belongs to, or null. The fulfil-and-check-out scanner
           * matches it against the booking's outstanding reservations so it can
           * count only units that actually fulfil one. Absent on older servers.
           */
          assetModelId?: string | null;
          category: { name: string } | null;
          location: { name: string } | null;
        } & AssetQuantityFields &
          AssetOutOfServiceFields)
      | null;
    /** Set when the QR is linked to a kit instead of an asset */
    kit: ScannedKit | null;
  };
};

/**
 * Machine-readable failure discriminator carried by the QR RESOLVE error
 * payloads (`{ error: { message, reason?, qrId? } }`), surfaced client
 * side via `apiFetch`'s `errorDetails`. Mirrors the server's
 * `ResolveMobileCodeFailureReason`.
 *
 * `"unclaimed"` — the QR row exists, has no organization yet (a printed
 * Shelf code nobody claimed) and is not linked to an asset or kit. The
 * scanner offers the native claim → create / link flow for it. (The link
 * route does not emit this: it claims an unclaimed code inline.) Absence of a
 * reason (plain not-found 404, wrong-org 403, or an orgless-but-linked
 * corrupted row the web claim flow refuses) MUST keep the existing dead-end /
 * web-bridge behaviour — never offer claim for those.
 */
export type QrResolveFailureReason = "unclaimed";

/**
 * Response of `POST /api/mobile/qr/claim` and `POST /api/mobile/qr/link-asset`:
 * the mutated QR summary. After a claim, `assetId`/`kitId` are both `null`
 * (freshly claimed codes are unlinked); after a link, `assetId` is the linked
 * asset's id (navigate straight to its detail) and `kitId` stays `null`.
 */
export type QrMutationResponse = {
  qr: {
    id: string;
    organizationId: string;
    assetId: string | null;
    kitId: string | null;
  };
};

export type BarcodeResponse = {
  barcode: {
    id: string;
    value: string;
    type: string;
    assetId: string | null;
    kitId: string | null;
    organizationId: string;
    /** The linked asset, shaped like the QR resolve's. See {@link QrResponse}. */
    asset:
      | ({
          id: string;
          title: string;
          status: string;
          mainImage: string | null;
          /** Set when the asset belongs to a kit (drives scanner batch blockers) */
          kitId: string | null;
          /** Drives the scan-to-booking "not available to book" blocker */
          availableToBook: boolean;
          /**
           * When the asset was archived (ISO), `null` while active. Drives the
           * scanner's "Archived" badge and its archived blocker. Absent on
           * servers that predate archiving.
           */
          archivedAt?: string | null;
          /**
           * Model this asset belongs to, or null. Lets the fulfil scanner tell a
           * unit that fulfils a reservation from one that does not. Absent on
           * older servers.
           */
          assetModelId?: string | null;
          category: { name: string } | null;
          location: { name: string } | null;
        } & AssetQuantityFields &
          AssetOutOfServiceFields)
      | null;
    /** Set when the barcode is linked to a kit instead of an asset */
    kit: ScannedKit | null;
  };
};

// ── Kits ────────────────────────────────────────────────

export type KitStatus = "AVAILABLE" | "IN_CUSTODY" | "CHECKED_OUT";

export type KitListItem = {
  id: string;
  name: string;
  status: KitStatus;
  image: string | null;
  imageExpiration: string | null;
  _count: { assets: number };
  category: { id: string; name: string } | null;
  location: { id: string; name: string } | null;
  custody: { custodian: { id: string; name: string } } | null;
  /**
   * Active members that are out of service. An available kit with one reads
   * "Out of service"; a held kit keeps its status beside a "Has out-of-service
   * asset" chip. Absent from a server that does not send it, and then read as
   * none.
   */
  outOfServiceAssets?: OutOfServiceKitMember[];
};

export type KitsResponse = {
  kits: KitListItem[];
  /**
   * The `status` values this list accepts. Absent from a server that cannot
   * filter by `OUT_OF_SERVICE`, and the "Out of service" chip then stays away.
   */
  statusFilters?: string[];
  page: number;
  perPage: number;
  totalCount: number;
  totalPages: number;
};

export type KitDetailAsset = {
  id: string;
  title: string;
  status: string;
  /**
   * When the member was archived (ISO), `null` while it is active. Archived
   * members stay listed with an "Archived" badge but count toward nothing:
   * the server leaves them out of `totalValue`. Absent on servers that
   * predate archiving.
   */
  archivedAt?: string | null;
  valuation: number | null;
  mainImage: string | null;
  thumbnailImage: string | null;
  category: { id: string; name: string } | null;
  location: { id: string; name: string } | null;
  // QT-aware fields (additive; absent on older servers). `kitQuantity` is the
  // units of this asset held by the kit (AssetKit.quantity).
  type?: AssetType;
  kitQuantity?: number;
  unitOfMeasure?: string | null;
} & AssetOutOfServiceFields;

export type KitDetail = {
  id: string;
  name: string;
  description: string | null;
  status: KitStatus;
  image: string | null;
  imageExpiration: string | null;
  createdAt: string;
  updatedAt: string;
  category: { id: string; name: string; color: string } | null;
  location: { id: string; name: string } | null;
  qrCodes: { id: string }[];
  /**
   * The identifier this workspace labels its kits with, resolved server-side.
   * Kits carry no SAM ID and no per-kit override, so a workspace preferring
   * SAM IDs resolves to the Shelf QR with `isFallback` set.
   *
   * Absent on older servers — treat a missing value as "show the QR".
   */
  displayCode?: ResolvedDisplayCode | null;
  /** The kit's alternative codes. Empty without the add-on. */
  barcodes?: { id: string; type: BarcodeSymbology; value: string }[];
  organization: { currency: string };
  /** Sum of the contained assets' valuation (computed server-side). */
  totalValue: number;
  custody: {
    createdAt: string;
    custodian: {
      id: string;
      name: string;
      user: {
        firstName: string | null;
        lastName: string | null;
        email: string;
      } | null;
    };
  } | null;
  assets: KitDetailAsset[];
};

export type KitDetailResponse = { kit: KitDetail };

/** Intents accepted by POST /api/mobile/kits/bulk-actions */
export type KitBulkIntent =
  | "assign-custody"
  | "release-custody"
  | "update-location";

export type TeamMember = {
  id: string;
  name: string;
  user: {
    id: string;
    firstName: string | null;
    lastName: string | null;
    profilePicture: string | null;
  } | null;
};

export type TeamMembersResponse = {
  teamMembers: TeamMember[];
  page?: number;
  perPage?: number;
  totalCount?: number;
  totalPages?: number;
};

export type Location = {
  id: string;
  name: string;
  description: string | null;
  image: string | null;
  parentId: string | null;
};

export type LocationsResponse = {
  locations: Location[];
  page?: number;
  perPage?: number;
  totalCount?: number;
  totalPages?: number;
  /**
   * Set only on requests sent without `page` and `perPage`: true when the
   * server's 1000-row cap cut the list, so `locations` is not every location.
   */
  truncated?: boolean;
};

export type CustodyResponse = {
  asset: {
    id: string;
    title: string;
    status: string;
    custody: {
      custodian: { id: string; name: string };
    } | null;
  };
};

/**
 * Response of the mobile assign-quantity / release-quantity custody endpoints
 * (QUANTITY_TRACKED assets only). `asset` is the refreshed detail-shaped
 * asset when the server includes it; the client refetches the detail after
 * success regardless, so consumers must tolerate the field being absent.
 */
export type QuantityCustodyResponse = {
  success: boolean;
  /**
   * Refreshed viewer-shaped asset. The route always serializes the key and
   * sends `null` when the post-commit refresh failed (the mutation itself
   * still succeeded) — same wire contract as {@link AdjustQuantityResponse}.
   */
  asset?: AssetDetail | null;
};

/**
 * Response of the mobile adjust-quantity endpoint — same envelope as the
 * quantity-custody mutations: `asset` is the refreshed, viewer-shaped asset.
 * The route always serializes the key and sends `null` when the post-commit
 * refresh failed (the mutation itself still succeeded), so the type carries
 * `| null` to match the wire truth.
 */
export type AdjustQuantityResponse = {
  success: boolean;
  asset?: AssetDetail | null;
};

export type UpdateLocationResponse = {
  asset: {
    id: string;
    title: string;
    location: { id: string; name: string } | null;
  };
  /**
   * Units now placed at the location (per-row AssetLocation.quantity; 1 for
   * INDIVIDUAL assets). Absent on the no-op short-circuit and on older
   * servers.
   */
  placedQuantity?: number;
};

export type UpdateImageResponse = {
  asset: {
    id: string;
    title: string;
    mainImage: string | null;
    thumbnailImage: string | null;
  };
};

/**
 * Response of the three mobile bulk endpoints (bulk-assign-custody,
 * bulk-release-custody, bulk-update-location).
 *
 * The two custody endpoints skip QUANTITY_TRACKED assets in a mixed selection
 * and report the count via `skippedQuantityTracked`; a selection that is 100%
 * quantity-tracked surfaces as an error envelope instead (never a skip count).
 *
 * bulk-update-location never skips: a list holding a QUANTITY_TRACKED asset is
 * refused with an error envelope that names the assets, and no assets move.
 *
 * For every other eligibility rule the client-side blockers
 * (lib/batch-blockers.ts) keep batches clean before submit.
 */
export type BulkActionResponse = {
  success: boolean;
  /**
   * Count of QUANTITY_TRACKED assets the server skipped (additive; absent on
   * older servers). Always 0 for all-INDIVIDUAL batches.
   */
  skippedQuantityTracked?: number;
  /**
   * Bulk custody with `quantities` only: assets whose unit write the server
   * refused after its checks passed (a concurrent change). Nothing was written
   * for them; the rest of the request was. Absent when every write landed.
   */
  refusedQuantities?: { assetId: string; title: string; message: string }[];
  /**
   * Bulk custody: asset ids whose units the server moved. Present on every
   * response from a server that takes `quantities`; absent from older ones.
   */
  movedQuantityAssetIds?: string[];
};

export type BookingStatus =
  | "DRAFT"
  | "RESERVED"
  | "ONGOING"
  | "OVERDUE"
  | "COMPLETE"
  | "ARCHIVED"
  | "CANCELLED";

export type BookingListItem = {
  id: string;
  name: string;
  status: BookingStatus;
  from: string;
  to: string;
  createdAt: string;
  custodianName: string | null;
  custodianImage: string | null;
  assetCount: number;
  /**
   * Outstanding book-by-model reservations still to assign (units reserved at
   * the model level with no concrete asset behind them yet). They don't stop a
   * check-out; they stay open on the booking until scanned or released.
   * Optional for back-compat with an older server response.
   */
  outstandingModelCount?: number;
  /**
   * How many UNITS those reservations still need, summed across them. The
   * count above answers "is anything outstanding?"; this answers "how much?",
   * which is what the card shows next to the asset count so a booking holding
   * reserved units never reads as empty. Optional for back-compat: installs
   * running against an older server fall back to showing nothing extra.
   */
  outstandingModelUnitCount?: number;
};

export type BookingsResponse = {
  bookings: BookingListItem[];
  page: number;
  perPage: number;
  totalCount: number;
  totalPages: number;
};

/**
 * One BookingAsset slice of a QUANTITY_TRACKED asset on a booking: its booked
 * units and its source (a kit, or standalone when `kit` is null). Additive —
 * absent on older servers, in which case the app renders the merged row.
 */
export type BookingAssetSlice = {
  bookingAssetId: string;
  quantity: number;
  assetKitId: string | null;
  kit: { id: string; name: string } | null;
  /**
   * The location this slice's units left from, recorded at check-out. Set
   * only for a standalone slice of a pool placed at two or more locations
   * once it is out; null otherwise. Absent on older servers.
   */
  sourceLocation?: { id: string; name: string } | null;
  /**
   * Where this slice's units come from, one part per source ("Demo
   * Warehouse 8", "Unplaced 7"), the same parts the web booking row shows.
   * Set only for a standalone pool slice planned by source; empty otherwise.
   * Absent on older servers.
   */
  sources?: BookingSourcePart[];
  /**
   * How the slice plans its sources. `MANUAL` is a split set by hand, which
   * the adjust-quantity request can hand back to Shelf with
   * {@link AdjustBookingSourcesInput}. Absent on older servers.
   */
  sourceAllocation?: "LEGACY" | "KIT" | "AUTO" | "MANUAL";
  /**
   * Where this slice's returned units go when the operator picks nothing at
   * check-in: the "Return to" picker's first option. Sent only for a
   * standalone pool slice, only to a caller who may choose
   * (`canChooseReturnLocation`), and only while the booking can be checked
   * in. Absent otherwise and on older servers.
   */
  returnOrigin?: ReturnOrigin;
};

/** A standalone pool slice's check-in origin, as the booking payload sends it. */
export type ReturnOrigin = {
  /** The origin location; null for Unplaced or an origin with no single name. */
  locationId: string | null;
  /** The origin's name, "Unplaced", or "Where they came from". */
  label: string;
};

/**
 * The `sources` value the app sends on an adjust-quantity request: `AUTO`
 * hands a slice's split back to Shelf, so the allocation rule picks the
 * sources again. The app never sets a split by hand (it has no per-source
 * free units to check one against).
 */
export type AdjustBookingSourcesInput = { mode: "AUTO" };

/** One manual placement of a pool, as a check-out source question lists it. */
export type CheckoutSourcePlacement = {
  locationId: string;
  name: string;
  /** Units placed there. */
  placed: number;
  /** Units in custody taken from there. */
  inCustody: number;
  /** Units out on other bookings that left from there. */
  onBooking: number;
  /** Units that location has left to give. */
  left: number;
  /**
   * Units this booking can take from there: on hand now, capped by what is
   * free over the booking's dates. Absent on older servers.
   */
  available?: number;
};

/**
 * One pool on a booking that check-out asks "Where do the units come from?"
 * about: a pool placed at two or more locations whose slice has not gone out
 * yet. The answer is sent as `sourceLocations[sliceId]`.
 */
export type CheckoutSourceQuestion = {
  /** The BookingAsset row the answer is recorded on. */
  sliceId: string;
  assetId: string;
  title: string;
  unitOfMeasure: string | null;
  /** Units this slice sends out. */
  quantity: number;
  placements: CheckoutSourcePlacement[];
  /** Units of the pool that sit at no location. */
  unplaced: number;
  /**
   * Unplaced units this booking can take, on the same terms as a
   * placement's `available`. Absent on older servers.
   */
  unplacedAvailable?: number;
  /**
   * The option to pre-select: the server's own answer when nothing is
   * picked. A location id, null for Unplaced, or `AS_PLANNED_SOURCE` for a
   * slice whose units leave by their planned sources.
   */
  defaultLocationId: string | null;
  /**
   * True when the slice already has sources planned: picking nothing sends
   * its units out by that plan. Absent on older servers.
   */
  fromAllocation?: boolean;
  /**
   * The plan "As planned" sends out, as one line ("Demo Warehouse 8 ·
   * Unplaced 7"). Sent only to an app that announces the `booking-sources`
   * capability, and only once sources are planned.
   */
  plannedSummary?: string;
};

export type BookingAsset = {
  id: string;
  title: string;
  status: string;
  /** False when the asset is flagged unavailable for bookings. */
  availableToBook?: boolean;
  /**
   * When the asset was archived (ISO), `null` while it is active. A DRAFT
   * booking can hold an asset archived after it was added; the row shows
   * "Archived" and the booking cannot be reserved until it is removed.
   * Absent on servers that predate archiving.
   */
  archivedAt?: string | null;
  mainImage: string | null;
  kitId: string | null;
  category: { id: string; name: string; color: string } | null;
  /**
   * Where the asset sits: its primary placement, or null when it is unplaced.
   * Optional because an older server does not send it, in which case the row
   * shows no location line.
   */
  location?: { id: string; name: string } | null;
  kit: { id: string; name: string } | null;
  // Quantity-tracked fields. The server sends `quantity` for every asset;
  // `type`/`unitOfMeasure`/`consumptionType` + the `remaining*` counts are what
  // the check-in / check-out pickers use. Optional for back-compat with older
  // server responses (the app falls back to bare-scan behaviour when absent).
  type?: AssetType;
  quantity?: number;
  unitOfMeasure?: string | null;
  consumptionType?: ConsumptionType | null;
  assetKitId?: string | null;
  /** Per-slice breakdown; present when the server sends it (see gap 1). */
  slices?: BookingAssetSlice[];
  /**
   * Booked units not yet returned, consumed, lost or damaged, and the cap the
   * check-in endpoint applies to every claim.
   *
   * NOT a check-in eligibility test on its own: it counts booked units that
   * never left, so a row nothing was ever checked out for reads as fully
   * outstanding. `unitsStillOut` in `lib/booking-kit-rows` is that test.
   */
  remainingToCheckIn?: number;
  /** Units still reserved on this booking that can still be checked out. */
  remainingToCheckOut?: number;
  /**
   * Units this booking has SENT OUT, summed across every slice and every
   * departure and NOT capped at the booked quantity — a row that went out,
   * came back and went out again reports more than it booked.
   *
   * Named apart from the web's `checkedOutQuantity` on purpose: that one is
   * per-slice and capped at booked, and so is the counter of the same name the
   * lifecycle progress bar reads. Reading this one with either rule in mind
   * gives a wrong answer that still renders. Absent from an older server.
   */
  dispatchedUnitsTotal?: number;
  /**
   * Units returned, consumed, lost or damaged on this booking, summed across
   * every slice and likewise UNCAPPED. Only meaningful against
   * {@link BookingAsset.dispatchedUnitsTotal} — the two measure the same
   * lifetime, and mixing either with a capped counter misreports a repeat
   * trip. Absent from an older server.
   */
  dispositionedUnitsTotal?: number;
  /**
   * Whether this booking has sent the asset out (a slice's check-out marker),
   * whether or not it has come back. Never read `status` for this: it may come
   * from another booking. The out-of-service rule reads it
   * (`outOfServiceStillToGoOut` in `lib/out-of-service.ts`). Absent on an
   * older server.
   */
  checkedOutOnBooking?: boolean;
} & AssetOutOfServiceFields;

/**
 * Per-asset check-in disposition for a QUANTITY_TRACKED asset: how many of the
 * checked-out units were returned / consumed / lost / damaged. Sum must be
 * <= the asset's `remainingToCheckIn`. Mirrors the web check-in drawer.
 */
export type CheckinDisposition = {
  assetId: string;
  bookingAssetId?: string | null;
  returned?: number;
  consumed?: number;
  lost?: number;
  damaged?: number;
};

/**
 * Per-asset check-out disposition for a QUANTITY_TRACKED asset: how many units
 * to take now. `quantity` must be <= the asset's `remainingToCheckOut`.
 */
export type CheckoutDisposition = {
  assetId: string;
  bookingAssetId?: string | null;
  quantity: number;
};

/**
 * A model reservation the booking's dates can no longer fill, for example
 * after a unit of the model was archived. Sent only while units can still be
 * assigned.
 */
export type BookingModelShortfall = {
  assetModelId: string;
  modelName: string;
  /** Units of the reservation still unassigned. */
  outstanding: number;
  /** Units the booking can still get for its dates, after its named units. */
  available: number;
  /** Units the reservation is promised beyond what the pool holds. */
  short: number;
};

/**
 * A book-by-model reservation on a booking: intent to reserve `quantity` units
 * of an `AssetModel` without picking specific assets upfront. `outstanding` is
 * how many are still waiting to be assigned via scan-to-assign;
 * `fulfilledAt` non-null means every unit has been assigned (read-only history).
 */
export type BookingModelRequest = {
  id: string;
  assetModelId: string;
  assetModelName: string;
  quantity: number;
  fulfilledQuantity: number;
  outstandingQuantity: number;
  fulfilledAt: string | null;
};

/**
 * A kit whose members this booking holds, as sent alongside `assets`.
 *
 * `assetCount` is the kit's OWN membership size — how many assets belong to
 * the kit in the workspace — not how many of them this booking holds. The two
 * differ whenever a booking took only part of a kit, and the difference is
 * what decides whether a removal may name the kit instead of its assets.
 */
export type BookingKit = {
  id: string;
  name: string;
  status: KitStatus;
  image: string | null;
  imageExpiration: string | null;
  category: { id: string; name: string; color: string } | null;
  location: { id: string; name: string } | null;
  assetCount: number;
};

export type BookingDetail = {
  id: string;
  name: string;
  description: string | null;
  status: BookingStatus;
  from: string;
  to: string;
  createdAt: string;
  updatedAt: string;
  creator: {
    id: string;
    /** Preferred over first+last when set — see `formatPersonName`. */
    displayName: string | null;
    firstName: string | null;
    lastName: string | null;
  };
  custodianUser: {
    id: string;
    /** Preferred over first+last when set — see `formatPersonName`. */
    displayName: string | null;
    firstName: string | null;
    lastName: string | null;
    profilePicture: string | null;
  } | null;
  custodianTeamMember: {
    id: string;
    name: string;
    /** The team member's user, once they have accepted an invite. */
    userId?: string | null;
  } | null;
  tags: { id: string; name: string; color: string | null }[];
  assets: BookingAsset[];
  /**
   * The kits the assets above group under, in the order the booking first
   * meets them. Absent on an older server, where the detail screen still
   * groups members under a header built from `asset.kit` but shows no kit
   * image, status badge, category or location.
   */
  kits?: BookingKit[];
  assetCount: number;
  checkedOutCount: number;
  /** Book-by-model reservations (outstanding + fulfilled), matching the web. */
  modelRequests: BookingModelRequest[];
  /** Number of distinct models reserved (rows in `modelRequests`). */
  modelRequestCount: number;
  /** Total units still to assign across all model requests. */
  outstandingModelUnitCount: number;
  /**
   * Reservations the booking's dates can no longer fill. Absent from servers
   * that predate it, and then read as none.
   */
  modelReservationShortfalls?: BookingModelShortfall[];
  /**
   * True when any asset on this booking is already booked for the same window
   * — the third rule web's Reserve button disables on, and the one the client
   * cannot derive from `assets` (it needs the overlapping-booking query).
   *
   * Sent for DRAFT bookings only, since Reserve is its sole consumer. Optional
   * because a not-yet-updated server (rolling deploy) omits it; treat absent
   * as `false` rather than blocking Reserve.
   */
  hasAlreadyBookedAssets?: boolean;
  /**
   * True while this reservation request awaits a decision (the workspace
   * requires approval for a role and the booking has no `approvedAt`).
   * Optional for rolling-deploy safety: an older server omits it, and absent
   * must read as `false` so nothing is hidden.
   */
  isPendingApproval?: boolean;
  /**
   * Whether this caller may approve the pending request: the server's
   * `booking:approve` answer (Owner, Administrator, Manager), false unless
   * {@link isPendingApproval}. The booking screen offers "Approve request"
   * only when true; the approve endpoint enforces the permission on its own.
   * Absent on an older server.
   */
  canApprove?: boolean;
  /**
   * The request version this screen shows (the booking plus everything it
   * holds), sent back with Approve so a request that changed since is
   * refused. Present only with `canApprove`; absent on an older server.
   */
  requestVersion?: string | null;
  /**
   * True on a DRAFT whose reservation by this caller would wait for approval
   * (workspace requires it, and the caller's role is one whose reservations
   * do). The screen then words Reserve as a request. Absent on an older
   * server, which reads as a plain reservation.
   */
  reservationNeedsApproval?: boolean;
  /**
   * Segmented lifecycle progress (Booked / Partial / Fully out / Returned),
   * computed server-side by the SAME shared helper the web booking overview
   * uses, so the mobile progress bar shows identical numbers to web. `null` /
   * absent from an older server (rolling deploy) — the card is then omitted.
   */
  lifecycleProgress?: {
    totalUnits: number;
    bookedCount: number;
    partialCount: number;
    checkedOutCount: number;
    returnedCount: number;
    checkoutProgressCount: number;
    checkoutProgressPercentage: number;
    checkinProgressCount: number;
    checkinProgressPercentage: number;
    hasPartialCheckouts: boolean;
    hasPartialCheckins: boolean;
    countMode: "assets" | "units";
  } | null;
};

/** One comment on a booking, as `GET /api/mobile/bookings/:id/activity` sends it. */
export type BookingComment = {
  id: string;
  /** The stored Markdoc source; render it with `markdocToSegments`. */
  content: string;
  /** ISO timestamp. */
  createdAt: string;
  /** Null when the author's account was deleted. */
  author: { id: string; name: string } | null;
};

/**
 * One page of a booking's comments, newest first. Read through
 * `readBookingActivityPage` (`./booking-activity-payload.ts`), never cast.
 */
export type BookingActivityPage = {
  /**
   * The booking the comments belong to. Null from a server that does not
   * name it, which the screen still reads.
   */
  booking: { id: string; name: string } | null;
  comments: BookingComment[];
  /** Send back as `cursor` for the next page; null on the last page. */
  nextCursor: string | null;
  /** The name to show for each user id named in a mention tag. */
  mentionNames: Record<string, string>;
};

export type BookingDetailResponse = {
  booking: BookingDetail;
  checkedInAssetIds: string[];
  /**
   * The assets this booking sent out, from the per-slice check-out markers.
   * `checkedInAssetIds` is filled for ONGOING/OVERDUE only, so on a finished
   * booking this is what tells a kit that went out and came back from one
   * that never left. Absent on an older server; the detail screen then treats
   * every member of a finished booking as having gone out, which is what a
   * quick check-out (no per-slice records) means anyway.
   */
  checkedOutAssetIds?: string[];
  /**
   * Whether the booking has any progressive check-out session (items scanned
   * out). With one, an asset absent from `checkedOutAssetIds` never left;
   * with none, the booking went out all at once. Absent on an older server,
   * which is read as false.
   */
  hasCheckoutSessions?: boolean;
  canCheckout: boolean;
  /**
   * Whether the EXPLICIT check-in paths — scan and select — are offered. They
   * submit to `partialCheckinBooking`, which refuses a row no slice of which
   * ever went out, so this is false on an active booking holding only
   * never-dispatched rows. Use {@link canCheckinAll} for the quick path.
   */
  canCheckin: boolean;
  /**
   * False when the workspace requires explicit (scan/select) check-in for the
   * caller's role — the app hides the quick "Check In All" button to match the
   * web, which never offers quick check-in under that policy.
   */
  canQuickCheckin: boolean;
  /**
   * Whether a check-in may send `returnLocations` (the caller may move
   * placements). The "Return to" picker shows only when true; the server
   * refuses choices without the right. Absent on an older server: no picker.
   */
  canChooseReturnLocation?: boolean;
  /**
   * Whether the quick "Check In All" is offered: an active booking, the
   * permission, and a workspace that allows quick check-in. It completes the
   * booking whatever went out, so unlike {@link canCheckin} it does not ask
   * whether anything is still in the field — matching web's `CheckinDropdown`.
   *
   * Absent on an older server; read absence as `canCheckin && canQuickCheckin`,
   * which is how that server gated the same button.
   */
  canCheckinAll?: boolean;
  /**
   * False when the workspace requires explicit (scan/select) check-out for the
   * caller's role. The app then hides the one-tap "Check Out All Assets", which
   * the server refuses for that role; selecting or scanning assets stays.
   * Absent on an older server, which never refuses it: read absence as `true`.
   */
  canQuickCheckout?: boolean;
  /**
   * Per-booking lifecycle-action availability, computed server-side mirroring
   * the web ActionsDropdown gating (role + status + permission). The detail
   * screen shows only the enabled actions; the server endpoints enforce the
   * same gates regardless.
   */
  bookingActions: {
    /**
     * Whether the caller may edit this booking (open, and one they write).
     * Optional: servers that predate the flag omit it, and the app then keeps
     * offering Edit as before.
     */
    canEdit?: boolean;
    canCancel: boolean;
    canArchive: boolean;
    /**
     * Whether the caller may discard this draft (archive a DRAFT): offered to
     * members who may archive but not delete. Optional: servers that predate
     * the flag omit it, and an absent flag hides the action.
     */
    canDiscardDraft?: boolean;
    canDuplicate: boolean;
    canDelete: boolean;
    /**
     * Whether the caller may extend this booking (ONGOING or OVERDUE, the
     * extend permission, and one they write). Optional: servers that predate
     * the flag omit it and have no extend endpoint, so an absent flag hides
     * the action.
     */
    canExtend?: boolean;
  };
  /**
   * Pools on this booking that check-out must ask "Where do the units come
   * from?" about (placed at two or more locations, not out yet). Empty when
   * nothing needs asking; absent on older servers.
   */
  checkoutSourceQuestions?: CheckoutSourceQuestion[];
};

export type BookingActionResponse = {
  success: boolean;
  booking: {
    id: string;
    name: string;
    status: BookingStatus;
  };
};

/**
 * Response of the fulfil-and-check-out endpoint. `remainingCount` is how many
 * booked assets are still to check out: above 0 when the workspace requires
 * explicit check-out and only the scanned units went out. Absent on an older
 * server, which always checks out the whole booking.
 */
export type FulfilAndCheckoutResponse = BookingActionResponse & {
  remainingCount?: number;
};

/**
 * A chosen return location that received fewer units than were returned to
 * it: the place they left from holds fewer now. The check-in still succeeded.
 */
export type ReturnMoveShortfall = {
  assetId: string;
  assetTitle: string;
  toLocationName: string;
  /** Returned units the check-in asked to move there. */
  requested: number;
  /** Units that moved there; less than `requested`. */
  moved: number;
  /** The sentence to show the operator. */
  message: string;
};

export type PartialCheckinResponse = {
  success: boolean;
  checkedInCount: number;
  remainingCount: number;
  isComplete: boolean;
  /**
   * Return moves that came up short, one per asset and location. Absent on
   * an older server.
   */
  returnMoveShortfalls?: ReturnMoveShortfall[];
  booking: {
    id: string;
    name: string;
    status: BookingStatus;
  };
};

export type PartialCheckoutResponse = {
  success: boolean;
  checkedOutCount: number;
  remainingCount: number;
  isComplete: boolean;
  booking: {
    id: string;
    name: string;
    status: BookingStatus;
  };
};

// ── Booking create / edit / reserve ─────────────────────

/** Common response from create / update / reserve mobile booking endpoints. */
export type BookingMutationResponse = {
  booking: {
    id: string;
    name: string;
    status: BookingStatus;
  };
  /**
   * Reserve only: whether the reservation became a request waiting for
   * approval, decided by the write itself. Absent on other mutations and on
   * servers that predate it.
   */
  isPendingApproval?: boolean;
  /**
   * Duplicate only: how many archived assets the server left out of the copy
   * (archived assets cannot be booked). Absent on other mutations and on
   * servers that predate archiving.
   */
  droppedArchivedCount?: number;
  /**
   * Duplicate only: models the copy reserved fewer units of than the source
   * had open, because the dates have fewer free or, when `failed`, because the
   * reservation could not be written. Absent on other mutations and on servers
   * that predate copying reservations.
   */
  reducedModelReservations?: {
    assetModelId: string;
    assetModelName: string;
    requested: number;
    reserved: number;
    failed?: boolean;
  }[];
};

/**
 * Payload for `POST /api/mobile/bookings/create`. Dates are local wire strings
 * in `yyyy-MM-dd'T'HH:mm` (no offset); `timeZone` is the device IANA zone so the
 * server can resolve them — there is no client-hint cookie on native. Assets are
 * optional at create (the picker/scanner add them afterwards, mirroring web).
 */
export type CreateBookingPayload = {
  name: string;
  startDate: string;
  endDate: string;
  timeZone: string;
  custodianTeamMemberId: string;
  description?: string;
  tags?: string[];
  assetIds?: string[];
};

/** Payload for `POST /api/mobile/bookings/update`. */
export type UpdateBookingPayload = {
  bookingId: string;
  name: string;
  startDate: string;
  endDate: string;
  timeZone: string;
  custodianTeamMemberId: string;
  description?: string;
  tags?: string[];
};

/**
 * Payload for `POST /api/mobile/bookings/extend`. `endDate` is a wall clock in
 * `yyyy-MM-dd'T'HH:mm` (no offset), read in `timeZone`, the preference zone the
 * picker edits in.
 */
export type ExtendBookingPayload = {
  bookingId: string;
  endDate: string;
  timeZone: string;
};

/** Response of the extend endpoint. `to` is the stored end, an ISO instant. */
export type ExtendBookingResponse = {
  booking: {
    id: string;
    name: string;
    status: BookingStatus;
    to: string;
  };
};

/**
 * Free units per quantity-tracked asset for one booking's window, this booking
 * excluded. `bookable` is the cap for a quantity prompt.
 */
export type BookingAssetAvailability = {
  assetId: string;
  total: number;
  bookable: number;
  reserved: number;
  inCustody: number;
  /**
   * Units the booking's standalone slice already holds; null when none.
   * Absent on older servers.
   */
  bookedQuantity?: number | null;
};

/** Response of `GET /api/mobile/bookings/asset-availability`. */
export type BookingAssetAvailabilityResponse = {
  availability: BookingAssetAvailability[];
};

/** Response of `POST /api/mobile/bookings/adjust-asset-quantity`. */
export type AdjustBookingAssetQuantityResponse = {
  success: boolean;
  /** The booked quantity now held. */
  quantity: number;
  /** The booked quantity held before the change. */
  previousQuantity: number;
};

export type RemoveBookingAssetsResponse = {
  booking: {
    id: string;
    name: string;
    status: BookingStatus;
  };
  removedCount: number;
};

/** Availability-aware asset row for the booking picker. */
export type AvailableAsset = {
  id: string;
  title: string;
  status: string;
  mainImage: string | null;
  mainImageExpiration: string | null;
  thumbnailImage: string | null;
  kitId: string | null;
  /**
   * The workspace's display code for this asset (QR Code ID by default, or a
   * SAM ID / barcode per the org preference), resolved server-side. Shown on
   * the picker row so the operator can match a physical label by eye and toggle
   * the exact unit. Null when the asset has no resolvable code.
   */
  displayCode?: { value: string; label: string } | null;
  /**
   * Quantity-tracked metadata (additive; older servers omit it). `type` gates
   * the quantity prompt, `quantity` is the pool, `availableQuantity` is what
   * the booking's window still has free with this booking excluded: the cap
   * the web picker applies to its quantity input. A row with nothing free
   * still arrives, with `availableQuantity: 0`, and the picker shows it as
   * unavailable.
   */
  type?: "INDIVIDUAL" | "QUANTITY_TRACKED";
  quantity?: number | null;
  unitOfMeasure?: string | null;
  availableQuantity?: number | null;
  /** Units this booking already holds of the row (standalone slice), if any. */
  bookedQuantity?: number | null;
} & AssetOutOfServiceFields;

export type AvailableAssetsResponse = {
  assets: AvailableAsset[];
  page: number;
  perPage: number;
  totalCount: number;
  totalPages: number;
};

/** Availability-aware kit row for the booking picker. */
export type AvailableKit = {
  id: string;
  name: string;
  status: string;
  /**
   * Members that are out of service. The picker shows such a kit disabled and
   * names them; the server refuses it either way. Absent from a server that
   * does not send it, and then read as none.
   */
  outOfServiceAssets?: OutOfServiceKitMember[];
};

export type AvailableKitsResponse = {
  kits: AvailableKit[];
  page: number;
  perPage: number;
  totalCount: number;
  totalPages: number;
};

/**
 * A bookable asset model in the book-by-model picker, with how many units are
 * free to reserve in the booking's window. `available` = total − in-custody −
 * reserved (concrete + via other model requests). Server-computed; the app
 * caps the reserve input with `modelReservationBounds`.
 */
export type AvailableModel = {
  id: string;
  name: string;
  total: number;
  available: number;
  /**
   * Units of this model the booking already holds by name, outside custody.
   * They come out of the same pool as the reservation. Optional because a
   * server older than this field does not send it; treat missing as 0.
   */
  namedNotInCustody?: number;
  inCustody: number;
  reservedConcrete: number;
  reservedViaRequest: number;
  /**
   * How many of the `available` units are still out on a booking whose end
   * has passed, and which bookings hold them. `bookings` is empty for a
   * member who does not see every booking. Optional because a server older
   * than this field does not send it; treat missing as none.
   */
  notReturned?: {
    count: number;
    bookings: { id: string; name: string; units: number }[];
  };
};

/**
 * The booking's existing model-level reservations as returned by the picker
 * (leaner than {@link BookingModelRequest} — no id/outstanding, since the
 * picker only needs current amounts to pre-fill inputs).
 */
export type AvailableModelExistingRequest = {
  assetModelId: string;
  assetModelName: string;
  quantity: number;
  fulfilledQuantity: number;
  fulfilledAt: string | null;
};

export type AvailableModelsResponse = {
  /** False when the workspace has no AssetModel at all — hide the picker. */
  showModelsTab: boolean;
  /** Per-model availability for this booking's window, for THIS page. */
  assetModels: AvailableModel[];
  /** Full workspace model count, ignoring any search. */
  totalAssetModels: number;
  /** This booking's existing model reservations, to pre-fill the inputs. */
  modelRequests: AvailableModelExistingRequest[];
  /** 1-based page this response represents. */
  page?: number;
  perPage?: number;
  /**
   * Models matching the current search — the pagination denominator. The
   * picker stops requesting pages once it holds this many rows.
   */
  matchedAssetModels?: number;
  totalPages?: number;
};

/** Response from the model-request upsert/remove endpoint. */
export type ModelRequestMutationResponse = {
  success: boolean;
};

export type BookingTag = { id: string; name: string };

export type BookingTagsResponse = {
  tags: BookingTag[];
};

// ── Audit Types ────────────────────────────────────────

export type AuditStatus = "PENDING" | "ACTIVE" | "COMPLETED" | "CANCELLED";
export type AuditAssetStatus = "PENDING" | "FOUND" | "MISSING" | "UNEXPECTED";

export type AuditListItem = {
  id: string;
  name: string;
  description: string | null;
  status: AuditStatus;
  expectedAssetCount: number;
  foundAssetCount: number;
  missingAssetCount: number;
  unexpectedAssetCount: number;
  dueDate: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  createdBy: { firstName: string | null; lastName: string | null };
  assigneeCount: number;
  /**
   * True when the authenticated mobile user is among the audit's
   * assignees. Server-computed on the list endpoint so the companion
   * can render a "Yours" marker without an extra round-trip per row.
   */
  isAssignedToMe: boolean;
};

export type AuditsResponse = {
  audits: AuditListItem[];
  page: number;
  perPage: number;
  totalCount: number;
  totalPages: number;
};

export type AuditExpectedAsset = {
  id: string;
  name: string;
  auditAssetId: string;
  /**
   * Units expected and counted on this row. Both null for an individual
   * asset; `foundQuantity` null until counted. Absent on servers that predate
   * audit counts.
   */
  expectedQuantity?: number | null;
  foundQuantity?: number | null;
  /** `Asset.unitOfMeasure`, for labelling the counts. */
  unitOfMeasure?: string | null;
  /**
   * Evidence recorded against this asset, whether or not anyone scanned it —
   * a note or photo can be attached to an expected asset directly.
   *
   * Optional because a server predating them omits both; absent then means
   * "unknown", and the caller falls back to the scan's counts.
   */
  auditNotesCount?: number;
  auditImagesCount?: number;
  mainImage: string | null;
  thumbnailImage: string | null;
  /**
   * Where the asset is supposed to be physically. Surfaced on the
   * audit detail row so the field worker can navigate to the right
   * shelf / room without leaving the audit context. Null when the
   * asset has no location set or the server didn't load it.
   */
  locationName: string | null;
  /**
   * Asset category name — helps when the image is generic and you
   * need to disambiguate "which laptop" among many identical rows.
   */
  categoryName: string | null;
  /**
   * Display name of the team member currently holding the asset, if
   * any. Helps explain why an expected asset can't be found at its
   * location (someone has it on loan).
   */
  custodianName: string | null;
  /**
   * When the asset was archived (ISO), `null` while it is active. The row
   * shows an "Archived" badge. Absent on servers that predate archiving.
   */
  archivedAt?: string | null;
  /**
   * When the asset was taken out of service (ISO), `null` while in service.
   * The row says "Out of service" on its meta line unless it is archived.
   * Absent from a server that does not send it, and then read as in service.
   */
  outOfServiceAt?: string | null;
};

export type AuditScanData = {
  /** AuditScan row id — stable across asset deletion. Absent on older
   * servers; consumers must keep a fallback. */
  id?: string;
  code: string;
  assetId: string;
  assetTitle: string;
  isExpected: boolean;
  scannedAt: string;
  auditAssetId: string | null;
  /** Asset's location name at scan time, or null if it has no location set. */
  assetLocationName: string | null;
  /** Number of COMMENT notes recorded against this scanned asset. */
  auditNotesCount: number;
  /** Number of condition photos uploaded for this scanned asset. */
  auditImagesCount: number;
  /**
   * The scanned asset has since been DELETED. Distinct from an empty title,
   * which a scan recorded before the snapshot columns existed also has.
   *
   * Absent on older servers, like `id` above — consumers must keep the empty
   * `assetId` fallback rather than trusting this alone.
   */
  assetDeleted?: boolean;
  /**
   * When the scanned asset was archived (ISO), `null` while it is active.
   * Absent on servers that predate archiving.
   */
  archivedAt?: string | null;
  /**
   * When the scanned asset was taken out of service (ISO), `null` while in
   * service. Absent from a server that does not send it.
   */
  outOfServiceAt?: string | null;
  /**
   * Units expected and counted on this row. Both null for an individual
   * asset; `foundQuantity` null until counted. Absent on servers that predate
   * audit counts.
   */
  expectedQuantity?: number | null;
  foundQuantity?: number | null;
  /** `Asset.unitOfMeasure`, for labelling the counts. */
  unitOfMeasure?: string | null;
};

export type AuditDetailResponse = {
  audit: {
    id: string;
    name: string;
    description: string | null;
    status: AuditStatus;
    expectedAssetCount: number;
    foundAssetCount: number;
    missingAssetCount: number;
    unexpectedAssetCount: number;
    /**
     * The summary's figures as the web overview shows them (an open audit's
     * from its rows, a completed audit's lines from its stored counters),
     * with the located lines split into fully found, counted short and not
     * counted. Absent on a server that does not send it: the phone then reads
     * the lines from the counters above and splits the located ones with the
     * payload's rows (`auditSummaryFigures`).
     */
    result?: AuditSummary;
    dueDate: string | null;
    startedAt: string | null;
    completedAt: string | null;
    createdAt: string;
    createdBy: {
      firstName: string | null;
      lastName: string | null;
      profilePicture: string | null;
    };
    assignments: {
      userId: string;
      firstName: string | null;
      lastName: string | null;
      profilePicture: string | null;
      role: string | null;
    }[];
  };
  expectedAssets: AuditExpectedAsset[];
  existingScans: AuditScanData[];
  canScan: boolean;
  canComplete: boolean;
};

/**
 * One note or photo recorded on an audit, as the evidence route serves it.
 *
 * `authorName` is null when the account has been removed — the evidence
 * survives the person, so the UI says "Unknown" rather than hiding the row.
 */
/**
 * One note a person wrote during an audit, as the evidence route serves it.
 *
 * Only `COMMENT` rows reach here — the system activity trail is `UPDATE` and is
 * filtered out server-side, so this never carries Markdoc tag source the phone
 * cannot render.
 *
 * @see GET /api/mobile/audits/:auditId/evidence
 */
export type AuditEvidenceNote = {
  id: string;
  content: string;
  createdAt: string;
  authorName: string | null;
  authorImage: string | null;
};

/**
 * One photo taken during an audit, as the evidence route serves it.
 *
 * URLs arrive resolved and ready to render — the client never rebuilds them.
 *
 * @see GET /api/mobile/audits/:auditId/evidence
 */
export type AuditEvidenceImage = {
  id: string;
  imageUrl: string;
  /** Always populated — the server falls back to `imageUrl`. */
  thumbnailUrl: string;
  description: string | null;
  /** When the photo was taken (from its EXIF), ISO; null when unknown. */
  capturedAt: string | null;
  /** How the photo reached Shelf; null when unknown. */
  captureSource: AuditPhotoCaptureSource | null;
  createdAt: string;
  authorName: string | null;
  authorImage: string | null;
};

/**
 * Everything recorded ON an audit, split the way the schema splits it.
 *
 * `general` is the completion note and any photos attached when the audit was
 * closed. `byAuditAsset` is keyed by the same `auditAssetId` the detail
 * payload already carries, so a row looks up its own evidence directly.
 *
 * @see GET /api/mobile/audits/:auditId/evidence
 */
export type AuditEvidenceResponse = {
  general: {
    notes: AuditEvidenceNote[];
    images: AuditEvidenceImage[];
  };
  byAuditAsset: Record<
    string,
    { notes: AuditEvidenceNote[]; images: AuditEvidenceImage[] }
  >;
  /**
   * The server clamped the response, so what arrived is the most recent rows
   * rather than all of them.
   *
   * The clamp applies across the WHOLE audit on an audit-wide request, so once
   * it bites, older per-asset buckets come back short — or empty — while their
   * count chips still promise the real number. Request a single
   * `auditAssetId` to get a bucket no unrelated row can clamp.
   *
   * Optional so a client built against an older server still type-checks;
   * absent means the server predates the flag, not that nothing was clamped.
   */
  truncated?: boolean;
};

export type RecordScanResponse = {
  success: boolean;
  scanId: string;
  auditAssetId: string | null;
  foundAssetCount: number;
  unexpectedAssetCount: number;
  /** The row's counts after this scan. Absent on servers without audit counts. */
  expectedQuantity?: number | null;
  foundQuantity?: number | null;
};

/**
 * Result of undoing a scan. The counts are recomputed server-side in the same
 * transaction as the removal, so the screen adopts them rather than
 * decrementing its own — an expected asset returns to "not scanned" while an
 * unexpected one leaves the audit entirely, which move different counters.
 */
export type RemoveScanResponse = {
  success: boolean;
  /** False when the scan was already gone — the undo is idempotent. */
  removed: boolean;
  foundAssetCount: number;
  missingAssetCount: number;
  unexpectedAssetCount: number;
};

export type CompleteAuditResponse = {
  success: boolean;
};

// ── Audit Notes & Images Types ────────────────────────────

export type AuditNoteUser = {
  id: string;
  firstName: string | null;
  lastName: string | null;
  displayName: string | null;
  email: string;
  profilePicture: string | null;
};

export type AuditNote = {
  id: string;
  content: string;
  createdAt: string;
  user: AuditNoteUser | null;
};

export type CreateAuditNoteResponse = {
  note: AuditNote;
};

export type AuditImage = {
  id: string;
  imageUrl: string;
  thumbnailUrl: string | null;
  description: string | null;
  auditSessionId: string;
  auditAssetId: string | null;
  uploadedById: string | null;
  createdAt: string;
};

export type UploadAuditImageResponse = {
  image: AuditImage;
};

export type DashboardAudit = {
  id: string;
  name: string;
  status: AuditStatus;
  expectedAssetCount: number;
  foundAssetCount: number;
  dueDate: string | null;
  /**
   * Number of users assigned; 0 = unassigned ("anyone can scan").
   * Optional: older webapp builds (before this field shipped) omit it, so
   * the client must tolerate its absence and hide ownership rather than
   * render "undefined assigned" against a not-yet-deployed server.
   */
  assigneeCount?: number;
  /** Whether the current user is among the assignees ("Assigned to you"). Optional — see `assigneeCount`. */
  isAssignedToMe?: boolean;
};

export type Category = {
  id: string;
  name: string;
  color: string;
  assetCount: number;
};

export type CategoriesResponse = {
  categories: Category[];
};

/** A tag assignable to an asset (asset-create tag picker). */
export type Tag = {
  id: string;
  name: string;
};

/** Response payload for `GET /api/mobile/tags` (the asset tag picker source). */
export type TagsResponse = {
  tags: Tag[];
  /**
   * Server-computed: whether the caller may mint a new tag via
   * `POST /api/mobile/tags/create` (admins/owners). Gates the picker's inline
   * "create tag" affordance so self-service users never see a control that
   * would 403. Optional so the app tolerates older servers (treated as false).
   */
  canCreate?: boolean;
};

/** Response payload for `POST /api/mobile/tags/create`. */
export type CreateTagResponse = {
  tag: Tag;
};

export type CreateAssetResponse = {
  asset: {
    id: string;
    title: string;
  };
};

/**
 * Server-accepted scalar value for a custom field on create / update.
 * The webapp coerces these into the appropriate stored representation:
 * - string  → TEXT / MULTILINE_TEXT / DATE (ISO) / OPTION (option text)
 * - number  → NUMBER / AMOUNT
 * - boolean → BOOLEAN
 * - null    → clear the value (UPDATE only)
 */
export type CustomFieldValue = string | number | boolean | null;

export type UpdateAssetPayload = {
  assetId: string;
  title?: string;
  description?: string;
  categoryId?: string;
  newLocationId?: string;
  currentLocationId?: string;
  /**
   * Full desired tag-id set (replace). Omit to leave tags unchanged; pass `[]`
   * to clear all tags.
   */
  tags?: string[];
  valuation?: number | null;
  /**
   * Custom field updates. Each entry is the customField `id` (NOT the asset's
   * custom-field-value row id) plus the new value. Omitted fields are left
   * unchanged on the server.
   */
  customFields?: { id: string; value: CustomFieldValue }[];
};

/**
 * Definition of an active custom field as returned by
 * `GET /api/mobile/custom-fields`. The companion uses this shape to render
 * the right input (via `CustomFieldInput`) and to enforce required-ness
 * client-side before submitting the create / update payload.
 *
 * Field semantics:
 * - `id`        — stable CustomField primary key; used as the dictionary
 *                 key on the form's local id → value map.
 * - `name`      — human-readable label shown above the input.
 * - `type`      — one of `TEXT`, `MULTILINE_TEXT`, `BOOLEAN`, `DATE`,
 *                 `NUMBER`, `AMOUNT`, `OPTION`. Drives input rendering.
 * - `helpText`  — optional hint shown next to the label (and forwarded as
 *                 an `accessibilityHint` to screen readers).
 * - `required`  — when true, the create / update screens block submit
 *                 until a non-empty value is provided. The server enforces
 *                 the same contract; the client check is a UX improvement.
 * - `options`   — only populated for `type === "OPTION"`. The allowed set
 *                 of values the user may pick from. Empty array / null for
 *                 every other type.
 */
/**
 * Discriminated union of all supported custom-field types. Keeping this as
 * a literal union (not `string`) catches typos at compile time — the most
 * common confusion is webapp internals using lowercase identifiers
 * (`"option"`, `"boolean"`) while the database and this API contract use
 * uppercase. Add a new constant here when introducing a new field type.
 */
export type MobileCustomFieldType =
  | "TEXT"
  | "MULTILINE_TEXT"
  | "BOOLEAN"
  | "DATE"
  | "NUMBER"
  | "AMOUNT"
  | "OPTION";

/**
 * How a TEXT custom field's value is read. `LINK` fields hold one web link:
 * the server refuses any other value with a 400 whose message the edit
 * screens show. `PLAIN` is every other field, of any type.
 *
 * Mirrors the `CustomFieldFormat` enum in
 * packages/database/prisma/schema.prisma, sent by
 * apps/webapp/app/routes/api+/mobile+/custom-fields.ts and
 * apps/webapp/app/routes/api+/mobile+/assets.$assetId.ts. The link rule
 * itself is shared, not mirrored: both apps read it from `@shelf/links`.
 */
export type MobileCustomFieldFormat = "PLAIN" | "LINK";

export type MobileCustomFieldDefinition = {
  id: string;
  name: string;
  type: MobileCustomFieldType;
  helpText: string | null;
  required: boolean;
  options: string[] | null;
  /** Absent on servers older than the Link format: read as `PLAIN`. */
  format?: MobileCustomFieldFormat;
};

/**
 * Response payload for `GET /api/mobile/custom-fields?orgId=...&categoryId=...`.
 * Returns the full set of active custom-field definitions that apply to the
 * selected category (or to "no category" when `categoryId` is omitted).
 */
export type CustomFieldsResponse = {
  customFields: MobileCustomFieldDefinition[];
};

export type UpdateAssetResponse = {
  asset: {
    id: string;
    title: string;
    description: string | null;
  };
};

export type DeleteAssetResponse = {
  success: boolean;
};

/** Response of `POST /api/mobile/asset/archive`. */
export type ArchiveAssetResponse = {
  asset: { id: string; archivedAt: string };
  /** How many draft bookings still hold the asset; `message` says the rest. */
  draftBookingCount: number;
  /** The web's "Asset archived" message, with the note on those drafts. */
  message: string;
};

/** Response of `POST /api/mobile/asset/reinstate`. */
export type ReinstateAssetResponse = {
  asset: { id: string; archivedAt: null };
};

/**
 * Response of `GET /api/mobile/asset/out-of-service?assetId=`: how many
 * upcoming or ongoing bookings hold the asset, for the take-out sheet.
 */
export type OutOfServiceImpactResponse = {
  activeBookingCount: number;
};

/** Body of `POST /api/mobile/asset/out-of-service`. */
export type TakeOutOfServicePayload = {
  assetId: string;
  /** 3 to 200 characters; the server trims and collapses whitespace. */
  reason: string;
  /** Expected back, a bare `YYYY-MM-DD`, or null for none. */
  until: string | null;
};

/** Response of `POST /api/mobile/asset/out-of-service`. */
export type TakeOutOfServiceResponse = {
  asset: {
    id: string;
    /** ISO timestamp. */
    outOfServiceAt: string;
    outOfServiceReason: string;
    /** A bare `YYYY-MM-DD`, or null. */
    outOfServiceUntil: string | null;
  };
  /**
   * How many book-by-model reservations of the asset's model are short of
   * units now, or null when the server could not count them after the
   * take-out committed.
   */
  modelReservationsShort: number | null;
};

/** Response of `POST /api/mobile/asset/back-in-service`. */
export type PutBackInServiceResponse = {
  asset: { id: string; outOfServiceAt: null };
};

/**
 * Response of `POST /api/mobile/asset/report-problem`: the report is saved.
 * `emailed` says whether anyone is being emailed about it; the server never
 * says how many.
 */
export type ReportProblemResponse = {
  emailed: boolean;
};

export type DashboardKPIs = {
  totalAssets: number;
  categories: number;
  locations: number;
  teamMembers: number;
  myCustody: number;
};

export type DashboardBooking = {
  id: string;
  name: string;
  status: BookingStatus;
  from: string;
  to: string;
  custodianName: string | null;
  assetCount: number;
};

export type DashboardAsset = {
  id: string;
  title: string;
  status: string;
  mainImage: string | null;
  category: { id: string; name: string; color: string } | null;
  createdAt: string;
  /**
   * When the asset was taken out of service (ISO), `null` while in service.
   * Absent from a server that does not send it, and then read as in service.
   */
  outOfServiceAt?: string | null;
};

export type DashboardResponse = {
  kpis: DashboardKPIs;
  /**
   * Asset counts per state, only the states that have assets. Besides the
   * three statuses it can carry `OUT_OF_SERVICE`: out-of-service assets nobody
   * holds, taken out of `AVAILABLE`, so the values still sum to the total.
   */
  assetsByStatus: Record<string, number>;
  newestAssets: DashboardAsset[];
  upcomingBookings: DashboardBooking[];
  activeBookings: DashboardBooking[];
  overdueBookings: DashboardBooking[];
  activeAudits: DashboardAudit[];
};

/**
 * One booking as the calendar needs it. Ranges, not points: `from`/`to` are
 * what get drawn as a band across the days the booking covers.
 *
 * @see {@link file://../../../webapp/app/routes/api+/mobile+/bookings.calendar.ts}
 */
export type CalendarBooking = {
  id: string;
  name: string;
  status: BookingStatus;
  from: string;
  to: string;
  custodianName: string | null;
};

/** Bookings overlapping the requested window. */
export type CalendarBookingsResponse = {
  bookings: CalendarBooking[];
  /**
   * The window held more bookings than one response carries. Rows come back
   * soonest first, so what is missing is the END of the window - the view has
   * to say so rather than draw those days as empty.
   */
  truncated?: boolean;
  /**
   * What the same filter matches beyond the visible month. The bookings LIST is
   * date-blind, so without this the calendar can look empty while the list is
   * full, and nothing explains the difference.
   */
  outsideWindow: {
    count: number;
    /** ISO date to jump to, or null when there is nothing outside. */
    jumpTo: string | null;
  };
};

/**
 * One row of an asset's booking history: the phone's answer to "when is this
 * asset out, and where has it been?".
 *
 * `custodianName` has three answers: a name, `null` when the booking has no
 * custodian, or `WITHHELD_CUSTODIAN_NAME` (`@shelf/labels`) when the viewer may
 * not see who holds it.
 *
 * @see {@link file://../../../webapp/app/routes/api+/mobile+/assets.$assetId.bookings.ts}
 */
export type AssetBookingRow = {
  id: string;
  name: string;
  status: BookingStatus;
  from: string;
  to: string;
  custodianName: string | null;
};

/**
 * One page of an asset's bookings, newest start first, plus the bookings the
 * asset is out on now (ONGOING and OVERDUE) wherever they fall in the paging.
 */
export type AssetBookingsResponse = {
  bookings: AssetBookingRow[];
  activeBookings: AssetBookingRow[];
  page: number;
  perPage: number;
  totalCount: number;
  totalPages: number;
};

// ── Push notifications ─────────────────────────────────

/**
 * Body of `POST /api/mobile/push-token`: this device, for the signed-in
 * person. Repeating it refreshes the server's `lastSeenAt`, and a token
 * another person registered moves to the caller.
 *
 * @see {@link file://../../../webapp/app/routes/api+/mobile+/push-token.ts}
 */
export type RegisterPushTokenPayload = {
  /** The `ExponentPushToken[...]` string from `getExpoPushTokenAsync`. */
  token: string;
  platform: "IOS" | "ANDROID";
  /** `expo-device` model name, at most 120 characters; null when unknown. */
  deviceName: string | null;
  /** This build's version, at most 20 characters; null when unknown. */
  appVersion: string | null;
};

/** Answer of both `POST` and `DELETE /api/mobile/push-token`. */
export type PushTokenResponse = { ok: true };

/**
 * Answer of `GET /api/mobile/notification-preferences`.
 *
 * @see {@link file://../../../webapp/app/routes/api+/mobile+/notification-preferences.ts}
 */
export type NotificationPreferencesResponse = {
  /** The four switches; all on for someone who never changed them. */
  preferences: NotificationPreferences;
  /** Whether any of the caller's workspaces' plans include push. */
  pushAvailable: boolean;
  /** Ids of the caller's workspaces whose plans include push. */
  organizationsWithPush: string[];
};

/** Answer of `PUT /api/mobile/notification-preferences`: all four switches. */
export type UpdateNotificationPreferencesResponse = {
  preferences: NotificationPreferences;
};
