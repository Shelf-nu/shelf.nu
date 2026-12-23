import type { ReactNode } from "react";
import { useCallback, useRef, useState } from "react";
import { m } from "framer-motion";
import { useSetAtom } from "jotai";
import type { ScanListItem } from "~/atoms/qr-scanner";
import { updateScannedItemAtom } from "~/atoms/qr-scanner";
import { Button } from "~/components/shared/button";
import { Td } from "~/components/table";
import type { ApiQueryResponseMeta } from "~/hooks/use-api-query";
import useApiQuery from "~/hooks/use-api-query";
import type {
  AssetFromBarcode,
  KitFromBarcode,
} from "~/routes/api+/get-scanned-barcode.$value";
import type {
  AssetFromQr,
  KitFromQr,
} from "~/routes/api+/get-scanned-item.$qrId";
import {
  RESTORED_LOOKUP_PARAM,
  RESTORED_LOOKUP_VALUE,
} from "~/utils/restored-scan-lookup";
import { tw } from "~/utils/tw";

// Type for the QR API response
type QrApiResponse = {
  error?: { message: string };
  qr?: {
    type: "asset" | "kit";
    asset?: AssetFromQr & {
      [key: string]: any; // Extend with any additional fields you need
    };
    kit?: KitFromQr & {
      [key: string]: any; // Extend with any additional fields you need
    };
  };
};

// Type for the Barcode API response
type BarcodeApiResponse = {
  error?: { message: string };
  barcode?: {
    type: "asset" | "kit";
    asset?: AssetFromBarcode & {
      [key: string]: any; // Extend with any additional fields you need
    };
    kit?: KitFromBarcode & {
      [key: string]: any; // Extend with any additional fields you need
    };
  };
};

// Union type for both responses
type ApiResponse = QrApiResponse | BarcodeApiResponse;

// Type for the row props
type GenericItemRowProps<T> = {
  qrId: string;
  item: ScanListItem | undefined;
  onRemove: (qrId: string) => void;
  renderItem: (item: T) => ReactNode;
  renderLoading: (qrId: string, error?: string) => ReactNode;
  /**
   * Optional additional search params to be sent to the get-scanned-item endpoint
   */
  searchParams?: Record<string, string>;
  /** Optional className to apply to the row wrapper (Tr) */
  className?: string;
  /**
   * Some drawers only support one item type (e.g. audits are asset-only —
   * kits have no `AuditAsset` record). When the resolved item matches this
   * type, it is stored with just an `error` instead of `data`/`type` — the
   * same shape already used for "Failed to fetch item" and duplicate-scan
   * errors. This routes the row through `renderLoading` (an error row: no
   * detail link, no clickable content) instead of `renderItem`, and keeps
   * it out of `data`-driven persistence loops entirely.
   */
  rejectItemType?: "asset" | "kit";
  /**
   * Message shown in the error row when the item matches `rejectItemType`.
   * Falls back to a generic message if omitted.
   */
  rejectItemMessage?: string;
  /**
   * When set, the remove button is disabled and this says why (on hover,
   * focus and to screen readers). Unset, the remove button is enabled.
   */
  removeDisabledReason?: string;
};

/**
 * Generic component for rendering a row in the scanned items table
 * With self-contained fetch functionality using useApiQuery hook
 */
export function GenericItemRow<T>({
  qrId,
  item,
  onRemove,
  renderItem,
  renderLoading,
  searchParams: additionalSearchParams,
  className: rowClassName,
  rejectItemType,
  rejectItemMessage,
  removeDisabledReason,
}: GenericItemRowProps<T>) {
  const setItem = useSetAtom(updateScannedItemAtom);

  // Track if item had data on initial mount (restored from DB)
  // to skip entrance animation and prevent list jumping on route changes
  const hadDataOnMountRef = useRef(!!item?.data);

  // Determine if we should fetch - only if we don't already have data or error
  const shouldFetch = !(item && (item.data || item.error));
  const searchParams = new URLSearchParams();
  // Add any additional search params
  if (additionalSearchParams) {
    Object.entries(additionalSearchParams).forEach(([key, value]) => {
      searchParams.append(key, value);
    });
  }
  // A row that fetches while still owed a lookup was put back from a scan
  // draft: a fresh scan never carries `pendingLookup`, and a lookup that got
  // no answer stores an `error`, which stops the fetch. Nobody scanned this
  // code just now, so the endpoint is told not to record a scan.
  if (item?.pendingLookup) {
    searchParams.set(RESTORED_LOOKUP_PARAM, RESTORED_LOOKUP_VALUE);
  }

  // Determine which API to call based on codeType
  const isBarcode = item?.codeType === "barcode";
  const apiEndpoint = isBarcode
    ? `/api/get-scanned-barcode/${encodeURIComponent(qrId)}`
    : `/api/get-scanned-item/${qrId}`;

  // Keep codeType in a ref so onSuccess doesn't need to re-run when item changes.
  const codeTypeRef = useRef(item?.codeType);
  codeTypeRef.current = item?.codeType;

  /**
   * Handle the API response. Runs directly from useApiQuery's onSuccess
   * callback instead of a useEffect so it fires exactly once per fetch.
   */
  const handleApiSuccess = useCallback(
    (apiResponse: ApiResponse, { status }: ApiQueryResponseMeta) => {
      if (apiResponse.error) {
        setItem({
          qrId,
          // A 4xx refuses the code itself (unknown, unlinked, not allowed),
          // and asking again would only be refused again. A 5xx is the
          // server failing, which says nothing about the code: like a
          // request with no answer, it stays owed a lookup so a scan draft
          // keeps it.
          item:
            status >= 500
              ? {
                  error: apiResponse.error.message,
                  pendingLookup: true,
                  codeType: codeTypeRef.current,
                }
              : { error: apiResponse.error.message },
        });
        return;
      }

      const dataSource = isBarcode
        ? (apiResponse as BarcodeApiResponse).barcode
        : (apiResponse as QrApiResponse).qr;

      // Reject unsupported item types at the point they resolve, before
      // they ever get `data`/`type` set. Storing only `error` reuses the
      // existing error-row rendering path (see `shouldShowItem` below),
      // so a rejected item never becomes clickable and never enters a
      // `data`-driven persistence pipeline.
      if (dataSource && dataSource.type === rejectItemType) {
        setItem({
          qrId,
          item: {
            error:
              rejectItemMessage ??
              `Scanning a ${rejectItemType} is not supported here.`,
          },
        });
        return;
      }

      if (dataSource && dataSource.type === "asset") {
        const itemWithType: ScanListItem = {
          data: dataSource.asset,
          type: "asset",
          codeType: codeTypeRef.current,
        };
        if (itemWithType.data) {
          setItem({ qrId, item: itemWithType });
        }
      } else if (dataSource && dataSource.type === "kit") {
        const itemWithType: ScanListItem = {
          data: dataSource.kit,
          type: "kit",
          codeType: codeTypeRef.current,
        };
        if (itemWithType.data) {
          setItem({ qrId, item: itemWithType });
        }
      }
    },
    [isBarcode, qrId, setItem, rejectItemType, rejectItemMessage]
  );

  /**
   * Handle fetch errors via the hook's onError callback rather than a
   * follow-up useEffect that would otherwise fire as a reactive listener.
   */
  const handleApiError = useCallback(() => {
    setItem({
      qrId,
      // The request got no answer, which says nothing about the code. Marking
      // it as still owed a lookup lets a scan draft hold on to it and try
      // again on the next visit, instead of dropping a good scan.
      item: {
        error: "Failed to fetch item",
        pendingLookup: true,
        codeType: codeTypeRef.current,
      },
    });
  }, [qrId, setItem]);

  // Use the API hook to fetch item data
  const { error: fetchError } = useApiQuery<ApiResponse>({
    api: apiEndpoint,
    searchParams,
    enabled: shouldFetch,
    onSuccess: handleApiSuccess,
    onError: handleApiError,
  });

  // Determine if we should show the item or loading state
  // Only show the item if we have both data and type (complete item)
  const shouldShowItem = item && item.data && item.type && !item.error;

  // Determine the current state for better loading UX
  const currentError =
    item?.error || (fetchError ? "Failed to fetch item" : undefined);

  return (
    <Tr skipEntrance={hadDataOnMountRef.current} className={rowClassName}>
      <Td className="w-full p-0 md:p-0">
        <div className="flex items-center justify-between gap-3 p-4 md:px-6">
          {shouldShowItem
            ? renderItem(item.data as unknown as T)
            : renderLoading(qrId, currentError)}
        </div>
      </Td>
      <Td>
        <Button
          type="button"
          className="border-none text-gray-500 hover:text-gray-700"
          variant="ghost"
          icon="trash"
          disabled={
            removeDisabledReason ? { reason: removeDisabledReason } : undefined
          }
          onClick={() => onRemove(qrId)}
          aria-label={
            item?.data && "title" in item.data
              ? `Remove scanned item: ${item.data.title}`
              : item?.data && "name" in item.data
              ? `Remove scanned item: ${item.data.name}`
              : "Remove scanned item"
          }
        />
      </Td>
    </Tr>
  );
}

/**
 * Base style for the animated row. Kept at module scope so the reference
 * is stable across renders.
 */
const TR_BASE_STYLE = {
  transform: "translateZ(0)",
  backgroundAttachment: "initial",
} as const;

// Animation wrapper for rows
export function Tr({
  children,
  skipEntrance = false,
  className,
}: {
  children: ReactNode;
  /** Skip entrance animation for items restored from DB to prevent jumping on route changes */
  skipEntrance?: boolean;
  className?: string;
}) {
  // Only hint the compositor to promote this row while the entrance
  // animation is actually running, so we don't leave will-change set
  // permanently (which wastes GPU memory and can degrade performance).
  const [isAnimating, setIsAnimating] = useState(!skipEntrance);

  const style = isAnimating
    ? { ...TR_BASE_STYLE, willChange: "transform" }
    : TR_BASE_STYLE;

  return (
    <m.tr
      initial={skipEntrance ? false : { opacity: 0, y: -80 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2 }}
      // Deliberately no `exit`. An exiting `m.tr` here never reports its
      // animation complete, so `AnimatePresence` never calls `safeToRemove`
      // and keeps the removed row mounted at its full 80px, leaving a gap
      // the operator cannot clear. Without an exit animation there is
      // nothing to wait on and removal lands on the next frame.
      onAnimationStart={() => setIsAnimating(true)}
      onAnimationComplete={() => setIsAnimating(false)}
      className={tw(
        "h-[80px] items-center border-b hover:bg-gray-50 [&_td]:border-b-0",
        className
      )}
      style={style}
    >
      {children}
    </m.tr>
  );
}

// Default loading state component
export function TextLoader({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  return <div className={tw("loading-text", className)}>{text}...</div>;
}

export function DefaultLoadingState({
  qrId,
  error,
  title,
}: {
  qrId: string;
  error?: string;
  /**
   * The item's name, when the row knows it: a scan the server refused keeps
   * its asset's data, so its row names what was scanned.
   */
  title?: string | null;
}) {
  return (
    <div className="max-w-full">
      {title ? <p className="font-medium text-gray-900">{title}</p> : null}
      <p>
        Code: <span className="font-semibold">{qrId}</span>
      </p>{" "}
      {error ? (
        <p className="whitespace-normal text-[12px] text-error-500">{error}</p>
      ) : (
        <TextLoader
          text="Fetching item"
          className="text-[10px] text-gray-500"
        />
      )}
    </div>
  );
}
