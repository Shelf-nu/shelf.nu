import type { Kit, Prisma, Barcode } from "@prisma/client";
import { TAG_WITH_COLOR_SELECT } from "~/modules/tag/constants";
import { KIT_ACTIVE_MEMBER_COUNT } from "./fields";
import { LOCATION_WITH_HIERARCHY } from "../asset/fields";
import { ASSET_MODEL_IMAGE_SELECT } from "../asset/image-select";
import { ASSET_OUT_OF_SERVICE_SELECT } from "../booking/constants";

export type UpdateKitPayload = Partial<
  Pick<
    Kit,
    | "name"
    | "description"
    | "status"
    | "image"
    | "imageExpiration"
    | "categoryId"
    | "locationId"
  >
> & {
  id: Kit["id"];
  organizationId: Kit["organizationId"];
  createdById: Kit["createdById"];
  barcodes?: (Pick<Barcode, "type" | "value"> & { id?: string })[];
};

// Define the static includes
export const GET_KIT_STATIC_INCLUDES = {
  location: LOCATION_WITH_HIERARCHY,
  custody: {
    select: {
      id: true,
      createdAt: true,
      custodian: {
        select: {
          id: true,
          name: true,
          user: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              displayName: true,
              profilePicture: true,
              email: true,
            },
          },
        },
      },
    },
  },
  organization: {
    select: { currency: true },
  },
};

export const KITS_INCLUDE_FIELDS = {
  // Members per kit (`AssetKit` is unique per asset and kit). Archived members
  // are out of service and left out of kit custody and bookings, so they are
  // not counted either.
  _count: KIT_ACTIVE_MEMBER_COUNT,
  // Code-resolution relations for the AssetCodeBadge / resolveDisplayCode.
  // Kits are code-bearing entities too (Qr.kitId, Barcode.kitId exist), so
  // every kit-listing surface needs these included to render the chip.
  // Kit v1 has no sequentialId / preferredBarcodeId — resolver tolerates that.
  qrCodes: { take: 1, select: { id: true } },
  barcodes: { select: { id: true, type: true, value: true } },
  custody: {
    select: {
      custodian: {
        select: {
          id: true,
          userId: true,
          name: true,
          user: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              displayName: true,
              profilePicture: true,
              email: true,
            },
          },
        },
      },
    },
  },
} satisfies Prisma.KitInclude;

/** Select used on the kit page for fetching the assets with minimal data */
export const KIT_SELECT_FIELDS_FOR_LIST_ITEMS = {
  id: true,
  title: true,
  mainImage: true,
  thumbnailImage: true,
  mainImageExpiration: true,
  // Model cover image for member assets with no image of their own
  ...ASSET_MODEL_IMAGE_SELECT,
  status: true,
  availableToBook: true,
  // Archived assets keep showing in the kit they belong to, flagged with the
  // "Archived" badge (issue #382).
  archivedAt: true,
  // The out-of-service state the row's status badge draws and explains.
  ...ASSET_OUT_OF_SERVICE_SELECT,
  type: true,
  quantity: true,
  unitOfMeasure: true,
  // why: `AssetKit.quantity` is the source of truth for "how many units
  // this kit holds". The kit-page row reads the matching pivot row (filter
  // by this route's kitId client-side) and renders `N / total units in
  // kit`. Previously the count was derived from `asset.quantity − operator
  // custody`, which is wrong once the kit can hold a strict subset of the
  // pool.
  // `id` is the `AssetKit` id — `BookingAsset.assetKitId` points at it, so the
  // kit page can resolve which bookings a row's removal would affect
  // (`getBookingImpactForAssetKits`).
  assetKits: {
    select: { id: true, kitId: true, quantity: true },
  },
  custody: {
    select: {
      quantity: true,
      kitCustodyId: true,
    },
  },
  // Asset-code resolution fields — see `app/modules/barcode/display.ts`.
  sequentialId: true,
  preferredBarcodeId: true,
  qrCodes: { take: 1, select: { id: true } },
  barcodes: { select: { id: true, type: true, value: true } },
  category: {
    select: {
      id: true,
      name: true,
      color: true,
    },
  },
  // Placement lives on the AssetLocation pivot. `quantity` is pulled so
  // the kit-page row can render per-location slices for qty-tracked
  // assets; the badge consumer reads the primary placement.
  assetLocations: {
    select: { quantity: true, location: LOCATION_WITH_HIERARCHY },
  },
  tags: TAG_WITH_COLOR_SELECT,
};

/** Type used for the list item component */
export type ListItemForKitPage = Prisma.AssetGetPayload<{
  select: typeof KIT_SELECT_FIELDS_FOR_LIST_ITEMS;
}>;
