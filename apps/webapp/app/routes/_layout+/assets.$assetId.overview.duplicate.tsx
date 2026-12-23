import { archivedAssetBlockedReason } from "@shelf/labels";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import {
  data,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import { useZorm } from "react-zorm";
import { z } from "zod";
import { AssetImage } from "~/components/assets/asset-image/component";
import {
  AssetStatusBadge,
  outOfServiceFieldsOf,
} from "~/components/assets/asset-status-badge";
import { Form } from "~/components/custom-form";
import Input from "~/components/forms/input";
import Icon from "~/components/icons/icon";
import Header from "~/components/layout/header";
import { Button } from "~/components/shared/button";
import { Spinner } from "~/components/shared/spinner";
import { useCanArchiveAssets } from "~/hooks/use-can-archive-assets";
import { ASSET_MODEL_IMAGE_SELECT } from "~/modules/asset/image-select";
import { duplicateAsset, getAsset } from "~/modules/asset/service.server";
import { canDuplicateAsset } from "~/modules/asset/utils";
import styles from "~/styles/layout/custom-modal.css?url";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import { MAX_DUPLICATES_ALLOWED } from "~/utils/constants";
import { sendNotification } from "~/utils/emitter/send-notification.server";
import { makeShelfError } from "~/utils/error";
import { isFormProcessing } from "~/utils/form";
import { getValidationErrors } from "~/utils/http";
import { payload, error, getParams, parseData } from "~/utils/http.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";

export const meta = () => [{ title: appendToMetaTitle("Duplicate asset") }];

/**
 * Loads the source asset for the duplicate dialog.
 *
 * Requires `asset: create`, since duplicating creates assets. The asset is read
 * org-scoped and carries its `type` and `quantity`, which the dialog uses to
 * refuse a quantity-tracked asset with no units in stock before submitting.
 *
 * @throws {Response} The error payload with its status when the user lacks
 *   permission or the asset is not in the active organization
 */
export async function loader({ context, request, params }: LoaderFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;
  const { assetId } = getParams(params, z.object({ assetId: z.string() }), {
    additionalData: { userId },
  });

  try {
    const { organizationId, userOrganizations } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.asset,
      action: PermissionAction.create,
    });

    const asset = await getAsset({
      id: assetId,
      organizationId,
      userOrganizations,
      request,
      include: {
        // Model cover image for an asset with no image of its own — the
        // duplicate dialog previews the source asset's rendered image.
        ...ASSET_MODEL_IMAGE_SELECT,
        custody: { select: { quantity: true } },
      },
    });

    return payload({
      header: {
        title: `Duplicate asset`,
        subHeading: "Choose the amount of duplicates you want to create.",
      },
      showModal: true,
      asset,
    });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, assetId });
    throw data(error(reason), { status: reason.status });
  }
}

const DuplicateAssetSchema = z.object({
  amountOfDuplicates: z.coerce
    .number()
    .min(1, { message: "There should be at least 1 duplicate." })
    .max(MAX_DUPLICATES_ALLOWED, {
      message: `There can be a max of ${MAX_DUPLICATES_ALLOWED} duplicates created at a time.`,
    }),
});

/**
 * Creates `amountOfDuplicates` copies of the asset through `duplicateAsset`.
 *
 * Redirects to the new asset for a single copy and to the assets index for
 * several. A client error from the service (for example a quantity-tracked
 * asset with no units in stock) is returned to the dialog as written.
 */
export async function action({ context, request, params }: ActionFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;
  const { assetId } = getParams(params, z.object({ assetId: z.string() }), {
    additionalData: { userId },
  });

  try {
    const { organizationId, userOrganizations } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.asset,
      action: PermissionAction.create,
    });

    const asset = await getAsset({
      id: assetId,
      organizationId,
      userOrganizations,
      include: {
        custody: { include: { custodian: true } },
        tags: true,
        customFields: true,
        // Pulled so an individual duplicate inherits the source asset's
        // primary placement (`duplicateAsset` reads it via
        // `getPrimaryLocation`). A quantity-tracked duplicate starts unplaced.
        assetLocations: {
          select: { location: { select: { id: true } } },
        },
      },
    });

    const { amountOfDuplicates } = parseData(
      await request.formData(),
      DuplicateAssetSchema
    );

    const duplicatedAssets = await duplicateAsset({
      asset,
      userId,
      amountOfDuplicates,
      organizationId,
    });

    sendNotification({
      title: "Asset successfully duplicated",
      message: `${asset.title} has been duplicated.`,
      icon: { name: "success", variant: "success" },
      senderId: userId,
    });

    return redirect(
      `/assets/${amountOfDuplicates > 1 ? "" : duplicatedAssets[0].id}`
    );
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, assetId });
    return data(error(reason), { status: reason.status });
  }
}

export function links() {
  return [{ rel: "stylesheet", href: styles }];
}

/**
 * Dialog for duplicating an asset, opened from the asset's Actions menu and the
 * assets index quick actions.
 *
 * Previews the source asset and asks how many copies to create. For a
 * quantity-tracked asset with no units in stock it explains why and disables
 * the form, matching the refusal in `duplicateAsset`. Server errors from the
 * action are shown below the buttons.
 */
export default function DuplicateAsset() {
  const zo = useZorm("DuplicateAsset", DuplicateAssetSchema);
  const { asset } = useLoaderData<typeof loader>();
  const navigation = useNavigation();
  const isProcessing = isFormProcessing(navigation.state);
  const actionData = useActionData<typeof action>();
  /** False for a quantity-tracked asset with no units in stock, which the
   * service refuses; the dialog says so before the user submits. */
  const canDuplicate = canDuplicateAsset(asset);
  /** An archived asset is out of service; `duplicateAsset` refuses it too. */
  const isArchived = Boolean(asset.archivedAt);
  const canReinstate = useCanArchiveAssets();
  const disabled = isProcessing || !canDuplicate || isArchived;

  return (
    <Form ref={zo.ref} method="post">
      <div className="modal-content-wrapper">
        <div className="inline-flex items-center justify-center rounded-full border-8 border-solid border-primary-50 bg-primary-100 p-1.5 text-primary">
          <Icon icon="duplicate" />
        </div>
        <Header hideBreadcrumbs classNames="[&>div]:border-b-0" />

        <div className="flex flex-col items-center gap-3 ">
          <div className="flex w-full items-center gap-3 rounded-md border p-4">
            <div className="flex size-14 shrink-0 items-center justify-center">
              <AssetImage
                asset={{
                  id: asset.id,
                  mainImage: asset.mainImage,
                  thumbnailImage: asset.thumbnailImage,
                  mainImageExpiration: asset.mainImageExpiration,
                  assetModel: asset.assetModel ?? null,
                }}
                alt={`Image of ${asset.title}`}
                className="size-full rounded-[4px] border object-cover"
              />
            </div>
            <div className="min-w-[130px]">
              <span className="word-break mb-1 block font-medium">
                {asset.title}
              </span>
              <div>
                <AssetStatusBadge
                  id={asset.id}
                  status={asset.status}
                  availableToBook={asset.availableToBook}
                  asset={asset}
                  isArchived={isArchived}
                  outOfService={outOfServiceFieldsOf(asset)}
                />
              </div>
            </div>
          </div>

          <Input
            type="number"
            label="Amount of duplicates"
            name={zo.fields.amountOfDuplicates()}
            defaultValue={1}
            placeholder="How many duplicates assets you want to create for this asset ?"
            className="w-full"
            disabled={disabled}
            required
            /* We have to find a way to normalize the error object when it comes from zod */
            error={
              zo.errors.amountOfDuplicates()?.message ||
              getValidationErrors<typeof DuplicateAssetSchema>(
                actionData?.error
              )?.amountOfDuplicates?.message
            }
          />

          {/* A copy is a new, working asset: it never inherits the state. */}
          {asset.outOfServiceAt && !isArchived ? (
            <p className="w-full text-sm text-gray-600">
              This asset is out of service. The copies start in service.
            </p>
          ) : null}

          {isArchived ? (
            <p
              id="duplicate-archived"
              className="w-full rounded border border-warning-300 bg-warning-25 p-4 text-sm text-warning-700"
            >
              <span className="block font-medium">Asset is archived</span>
              {archivedAssetBlockedReason({ canReinstate })}
            </p>
          ) : null}

          {canDuplicate ? null : (
            <p
              id="duplicate-no-units"
              className="w-full rounded border border-warning-300 bg-warning-25 p-4 text-sm text-warning-700"
            >
              <span className="block font-medium">No units to copy</span>
              This asset has no units in stock, and a quantity-tracked asset
              needs at least 1. Add stock with Adjust quantity, then duplicate
              it.
            </p>
          )}
        </div>
        <div className="mt-6 flex gap-3">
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
            disabled={disabled}
            aria-describedby={
              isArchived
                ? "duplicate-archived"
                : canDuplicate
                ? undefined
                : "duplicate-no-units"
            }
          >
            {isProcessing ? <Spinner /> : "Duplicate"}
          </Button>
        </div>
        {actionData?.error ? (
          <div className="text-error-500">
            <p className="font-medium">{actionData.error?.title || ""}</p>
            <p>{actionData?.error?.message}</p>
          </div>
        ) : null}
      </div>
    </Form>
  );
}
