/**
 * Create assets from stock
 *
 * The dialog behind "Create assets from stock" in a quantity-tracked asset's
 * Actions menu. It asks how many units to take out of the pool, from which
 * source when the pool has more than one, a name, the number to start at when
 * there are several, and an optional asset model, and creates that many
 * individually tracked assets in one step. It warns, without blocking, when
 * bookings plan to take the units from the chosen source.
 *
 * Needs both `asset: create` (new assets) and `asset: update` (the pool's
 * total goes down).
 *
 * @see {@link file://../../modules/asset/create-from-stock.server.ts}
 * @see {@link file://../../components/assets/actions-dropdown.tsx} - entry point
 */

import { useReducer, useState } from "react";
import { archivedAssetBlockedReason } from "@shelf/labels";
import type {
  ActionFunctionArgs,
  LoaderFunctionArgs,
  ShouldRevalidateFunctionArgs,
} from "react-router";
import { data, redirect, useActionData, useLoaderData } from "react-router";
import { useZorm } from "react-zorm";
import { z } from "zod";
import { CustodySourceSelect } from "~/components/assets/custody-source-select";
import { Form } from "~/components/custom-form";
import DynamicSelect from "~/components/dynamic-select/dynamic-select";
import Input from "~/components/forms/input";
import Icon from "~/components/icons/icon";
import Header from "~/components/layout/header";
import { Button } from "~/components/shared/button";
import { Spinner } from "~/components/shared/spinner";
import { useCanArchiveAssets } from "~/hooks/use-can-archive-assets";
import { useDisabled } from "~/hooks/use-disabled";
import type { AssetsFromStockSource } from "~/modules/asset/create-from-stock";
import {
  assetsFromStockBlockedReason,
  assetsFromStockMax,
  DEFAULT_START_NUMBER,
  MAX_ASSETS_FROM_STOCK,
  MAX_START_NUMBER,
  MIN_ASSET_NAME_LENGTH,
  plannedUnitsWarning,
} from "~/modules/asset/create-from-stock";
import {
  createAssetsFromStock,
  getAssetsFromStockChoices,
} from "~/modules/asset/create-from-stock.server";
import { defaultAssignSourceOption } from "~/modules/asset/custody-source";
import { getAsset } from "~/modules/asset/service.server";
import { isQuantityTracked } from "~/modules/asset/utils";
import { getAssetModels } from "~/modules/asset-model/service.server";
import styles from "~/styles/layout/custom-modal.css?url";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import { sendNotification } from "~/utils/emitter/send-notification.server";
import { makeShelfError, ShelfError } from "~/utils/error";
import { getValidationErrors } from "~/utils/http";
import { payload, error, getParams, parseData } from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { validatePermission } from "~/utils/permissions/permission.validator.server";
import { requirePermission } from "~/utils/roles.server";
import {
  optionalNumberFromString,
  requiredNumberFromString,
} from "~/utils/zod-numeric";

/** The tab title. */
export const meta = () => [
  { title: appendToMetaTitle("Create assets from stock") },
];

/**
 * Asserts the caller may both create assets and update the pool, counting
 * the workspace's permission switches for each.
 *
 * @returns The caller's context from `requirePermission`
 * @throws {ShelfError} 403 when either permission is missing
 */
async function requireCreateAndUpdate(request: Request, userId: string) {
  const context = await requirePermission({
    userId,
    request,
    entity: PermissionEntity.asset,
    action: PermissionAction.create,
  });
  await validatePermission({
    roles: context.userOrganizations.find(
      (o) => o.organization.id === context.organizationId
    )?.roles,
    workspace: context.currentOrganization,
    entity: PermissionEntity.asset,
    action: PermissionAction.update,
    organizationId: context.organizationId,
    userId,
  });
  return context;
}

/**
 * Loads the pool, its free units and sources, and the first page of asset
 * models for the picker.
 *
 * @throws {Response} The error payload with its status when the user lacks
 *   a permission or the asset is not in the active organization
 */
export async function loader({ context, request, params }: LoaderFunctionArgs) {
  const { userId } = context.getSession();
  const { assetId } = getParams(params, z.object({ assetId: z.string() }), {
    additionalData: { userId },
  });

  try {
    const { organizationId, userOrganizations } = await requireCreateAndUpdate(
      request,
      userId
    );

    const asset = await getAsset({
      id: assetId,
      organizationId,
      userOrganizations,
      request,
    });

    if (!isQuantityTracked(asset)) {
      throw new ShelfError({
        cause: null,
        message:
          "Only quantity-tracked assets have stock to create assets from.",
        additionalData: { assetId },
        label: "Assets",
        status: 400,
        shouldBeCaptured: false,
      });
    }

    const [choices, { assetModels, totalAssetModels }] = await Promise.all([
      getAssetsFromStockChoices({
        assetId,
        organizationId,
        total: asset.quantity ?? 0,
      }),
      // The same first page the asset form loads; search reaches the rest.
      getAssetModels({ organizationId, page: 1, perPage: 100 }),
    ]);

    return payload({
      header: {
        title: "Create assets from stock",
        subHeading:
          "Take units out of this stock and track each one as its own asset.",
      },
      showModal: true,
      asset: {
        id: asset.id,
        title: asset.title,
        unitOfMeasure: asset.unitOfMeasure,
        archivedAt: asset.archivedAt,
      },
      ...choices,
      assetModels,
      totalAssetModels,
    });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, assetId });
    throw data(error(reason), { status: reason.status });
  }
}

/** The dialog's fields. The service checks every bound again under the lock. */
const CreateAssetsFromStockSchema = z.object({
  count: requiredNumberFromString({ fieldName: "Number of assets" }).pipe(
    z
      .number()
      .int("Enter a whole number")
      .min(1, "Create at least 1 asset")
      .max(
        MAX_ASSETS_FROM_STOCK,
        `Create at most ${MAX_ASSETS_FROM_STOCK} assets at a time`
      )
  ),
  source: z.string().min(1, "Choose where the units come from"),
  title: z
    .string()
    .trim()
    .min(
      MIN_ASSET_NAME_LENGTH,
      `Enter a name of at least ${MIN_ASSET_NAME_LENGTH} characters`
    ),
  // Only sent when several assets are made; blank means the default.
  startNumber: optionalNumberFromString({
    blank: undefined,
    fieldName: "Start at",
  }).pipe(
    z
      .number()
      .int("Enter a whole number")
      .min(0, "Start at 0 or higher")
      .max(MAX_START_NUMBER, `Start at ${MAX_START_NUMBER} or lower`)
      .optional()
  ),
  assetModelId: z
    .string()
    .optional()
    .transform((value) => value || undefined),
});

/**
 * Creates the assets. One asset opens its page; several return to the pool,
 * whose activity note links all of them.
 */
export async function action({ context, request, params }: ActionFunctionArgs) {
  const { userId } = context.getSession();
  const { assetId } = getParams(params, z.object({ assetId: z.string() }), {
    additionalData: { userId },
  });

  try {
    const { organizationId } = await requireCreateAndUpdate(request, userId);

    const { count, source, title, startNumber, assetModelId } = parseData(
      await request.formData(),
      CreateAssetsFromStockSchema
    );

    const { assets } = await createAssetsFromStock({
      poolId: assetId,
      organizationId,
      userId,
      count,
      source,
      title,
      startNumber,
      assetModelId,
    });

    sendNotification({
      title:
        assets.length === 1
          ? "Asset created from stock"
          : `${assets.length} assets created from stock`,
      message: `The stock went down by ${assets.length}.`,
      icon: { name: "success", variant: "success" },
      senderId: userId,
    });

    return redirect(
      assets.length === 1 ? `/assets/${assets[0].id}` : `/assets/${assetId}`
    );
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, assetId });
    return data(error(reason), { status: reason.status });
  }
}

/**
 * Reloads the dialog after a refused submit too, which the router skips by
 * default: the stock may have changed since the dialog was opened, and then
 * the free units and source counts on screen are out of date.
 *
 * Not after a 403. The loader needs the same permissions as the action, so it
 * would throw and replace the whole page, and the refusal with it.
 */
export function shouldRevalidate({
  actionStatus = 200,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  return (
    defaultShouldRevalidate || (actionStatus >= 400 && actionStatus !== 403)
  );
}

/** The modal layout styles every overview dialog route loads. */
export function links() {
  return [{ rel: "stylesheet", href: styles }];
}

/** The place and the number the user is working on, as the dialog shows them. */
type Choices = {
  /**
   * The source on screen, pre-selected or picked. A reload can bring options
   * without it, because someone emptied that place in the meantime. Then no
   * other source takes over: the units leave from a place the user has seen
   * and chosen, so the dialog asks again.
   */
  shownSource: Pick<AssetsFromStockSource, "value" | "label"> | null;
  hasPickedSource: boolean;
  /** The typed text: a half-typed or empty field is no number yet. */
  countText: string;
  /**
   * The refused answer the user has already reacted to. A refusal describes
   * the number and source that were sent, so it leaves once either one
   * changes; the next refusal is a new answer and shows again.
   */
  answeredRefusal: ActionAnswer;
};

type ActionAnswer = ReturnType<typeof useActionData<typeof action>>;

type ChoicesAction =
  | {
      type: "source_picked";
      source: Choices["shownSource"];
      answered: ActionAnswer;
    }
  | { type: "count_changed"; countText: string; answered: ActionAnswer };

function choicesReducer(state: Choices, action: ChoicesAction): Choices {
  switch (action.type) {
    case "source_picked":
      return {
        ...state,
        shownSource: action.source,
        hasPickedSource: true,
        answeredRefusal: action.answered,
      };
    case "count_changed":
      return {
        ...state,
        countText: action.countText,
        answeredRefusal: action.answered,
      };
  }
}

function initialChoices(options: AssetsFromStockSource[]): Choices {
  return {
    shownSource: defaultAssignSourceOption(options) ?? options[0] ?? null,
    hasPickedSource: false,
    countText: "1",
    answeredRefusal: undefined,
  };
}

/**
 * The "Create assets from stock" dialog. The number field's maximum is the
 * smaller of the free units, what the chosen source has left, and
 * {@link MAX_ASSETS_FROM_STOCK}.
 */
export default function CreateAssetsFromStock() {
  const zo = useZorm("CreateAssetsFromStock", CreateAssetsFromStockSchema);
  const { asset, total, free, options } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const validationErrors = getValidationErrors<
    typeof CreateAssetsFromStockSchema
  >(actionData?.error);
  const isProcessing = useDisabled();
  const [
    { shownSource, hasPickedSource, countText, answeredRefusal },
    dispatch,
  ] = useReducer(choicesReducer, options, initialChoices);
  const refusal =
    actionData?.error && actionData !== answeredRefusal
      ? actionData.error
      : null;

  // Typed text, like `countText`: a half-typed or empty field is no number yet.
  const [startText, setStartText] = useState(String(DEFAULT_START_NUMBER));
  const source =
    options.find((option) => option.value === shownSource?.value) ?? null;
  const mustChooseSource = !source && options.length > 0;
  // Once used, the picker stays, also with one place left: it keeps the
  // keyboard focus, and shows the choice next to a refusal that names the
  // previous place. With no place left there is nothing to pick.
  const showSourcePicker =
    options.length >= 2 ||
    mustChooseSource ||
    (hasPickedSource && options.length > 0);
  const max = assetsFromStockMax(free, source?.left ?? 0);
  const unitLabel = asset.unitOfMeasure || "units";
  const isArchived = Boolean(asset.archivedAt);
  const canReinstate = useCanArchiveAssets();

  const blocked = isArchived
    ? archivedAssetBlockedReason({ canReinstate })
    : assetsFromStockBlockedReason({
        total,
        free,
        source,
        lostSource: source ? null : shownSource?.label,
        unitLabel,
      });
  const disabled = isProcessing || isArchived;

  const count = Number(countText);
  const isSeveral = Number.isInteger(count) && count > 1;
  const startNumber = startText.trim()
    ? Number(startText)
    : DEFAULT_START_NUMBER;
  const plannedWarning =
    source && !blocked && count <= max
      ? plannedUnitsWarning({ source, count, unitLabel })
      : null;

  return (
    <Form ref={zo.ref} method="post">
      <div className="modal-content-wrapper">
        <div className="inline-flex items-center justify-center rounded-full border-8 border-solid border-primary-50 bg-primary-100 p-1.5 text-primary">
          <Icon icon="duplicate" />
        </div>
        <Header hideBreadcrumbs classNames="[&>div]:border-b-0" />

        <div className="flex flex-col gap-3">
          <p className="text-sm text-gray-600">
            {free} {asset.unitOfMeasure || (free === 1 ? "unit" : "units")} of{" "}
            <strong>{asset.title}</strong> {free === 1 ? "is" : "are"} free.
            Each unit you take out becomes its own asset, and the stock goes
            down by the same number. This cannot be undone. New assets copy the
            description, category, tags, value, custom fields, image and booking
            availability.
          </p>

          {showSourcePicker ? (
            <CustodySourceSelect
              id={`create-from-stock-source-${asset.id}`}
              label="From location"
              name="source"
              options={options}
              value={source?.value ?? ""}
              onChange={(value) =>
                dispatch({
                  type: "source_picked",
                  source:
                    options.find((option) => option.value === value) ?? null,
                  answered: actionData,
                })
              }
              unitLabel={unitLabel}
              disabled={disabled}
            />
          ) : (
            <input type="hidden" name="source" value={source?.value ?? ""} />
          )}

          <Input
            type="number"
            label="Number of assets"
            name={zo.fields.count()}
            value={countText}
            onChange={(event) =>
              dispatch({
                type: "count_changed",
                countText: event.target.value,
                answered: actionData,
              })
            }
            min={1}
            max={Math.max(1, max)}
            step={1}
            className="w-full"
            disabled={disabled || max < 1}
            required
            aria-describedby={
              mustChooseSource ? undefined : "create-from-stock-count-hint"
            }
            error={
              validationErrors?.count?.message || zo.errors.count()?.message
            }
          />
          {mustChooseSource ? null : (
            <p
              id="create-from-stock-count-hint"
              className="-mt-2 text-sm text-gray-600"
            >
              Up to {Math.max(0, max)} at a time
              {source
                ? ` from ${
                    source.locationId ? source.label : "the unplaced units"
                  }`
                : null}
              .
            </p>
          )}

          <Input
            label="Name"
            name={zo.fields.title()}
            defaultValue={asset.title}
            className="w-full"
            disabled={disabled}
            required
            aria-describedby={
              isSeveral ? "create-from-stock-start-hint" : undefined
            }
            error={
              validationErrors?.title?.message || zo.errors.title()?.message
            }
          />
          {isSeveral ? (
            <>
              <Input
                type="number"
                label="Start at"
                name={zo.fields.startNumber()}
                value={startText}
                onChange={(event) => setStartText(event.target.value)}
                min={0}
                max={MAX_START_NUMBER}
                step={1}
                className="w-full"
                disabled={disabled}
                aria-describedby="create-from-stock-start-hint"
                error={
                  validationErrors?.startNumber?.message ||
                  zo.errors.startNumber()?.message
                }
              />
              <p
                id="create-from-stock-start-hint"
                className="-mt-2 text-sm text-gray-600"
              >
                {Number.isInteger(startNumber) && startNumber >= 0
                  ? `Each name gets a number after it, from ${startNumber} to ${
                      startNumber + count - 1
                    }.`
                  : "Each name gets a number after it."}
              </p>
            </>
          ) : null}

          <div className="flex flex-col gap-1">
            <DynamicSelect
              disabled={disabled}
              fieldName="assetModelId"
              model={{ name: "assetModel", queryKey: "name" }}
              triggerWrapperClassName="flex flex-col !gap-0 justify-start items-start [&_.inner-label]:w-full [&_.inner-label]:text-left"
              placeholder="No model"
              contentLabel="Asset Models"
              label="Asset model (optional)"
              initialDataKey="assetModels"
              countKey="totalAssetModels"
              closeOnSelect
              selectionMode="none"
              allowClear
            />
          </div>

          {blocked ? (
            <p
              id="create-from-stock-blocked"
              className="w-full rounded border border-warning-300 bg-warning-25 p-4 text-sm text-warning-700"
            >
              {blocked}
            </p>
          ) : null}
          {/* Always in the page, so a screen reader hears the warning when a
              typed number or another source brings it up. */}
          <div
            id="create-from-stock-planned"
            role="status"
            className={plannedWarning ? undefined : "sr-only"}
          >
            {plannedWarning ? (
              <p className="w-full rounded border border-warning-300 bg-warning-25 p-4 text-sm text-warning-700">
                {plannedWarning}
              </p>
            ) : null}
          </div>
        </div>

        <div className="mt-4 flex gap-3">
          <Button
            to=".."
            variant="secondary"
            width="full"
            disabled={isProcessing}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            width="full"
            type="submit"
            disabled={disabled || max < 1}
            aria-describedby={
              blocked
                ? "create-from-stock-blocked"
                : plannedWarning
                ? "create-from-stock-planned"
                : undefined
            }
          >
            {isProcessing ? <Spinner /> : "Create assets"}
          </Button>
        </div>
        {refusal ? (
          <div className="mt-3 text-sm text-error-500">
            <p className="font-medium">{refusal.title || ""}</p>
            <p>{refusal.message}</p>
          </div>
        ) : null}
      </div>
    </Form>
  );
}
