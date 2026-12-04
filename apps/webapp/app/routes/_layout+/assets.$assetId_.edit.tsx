import { useMemo } from "react";
import { CustomFieldFormat, TagUseFor } from "@prisma/client";
import { archivedAssetBlockedReason } from "@shelf/labels";
import { useAtomValue } from "jotai";
import type {
  ActionFunctionArgs,
  LoaderFunctionArgs,
  MetaFunction,
} from "react-router";
import { data, redirect, useLoaderData } from "react-router";
import { z } from "zod";
import { dynamicTitleAtom } from "~/atoms/dynamic-title-atom";
import { AssetForm, NewAssetFormSchema } from "~/components/assets/form";

import Header from "~/components/layout/header";
import type { HeaderData } from "~/components/layout/header/types";
import { Button } from "~/components/shared/button";
import { db } from "~/database/db.server";
import {
  deleteOtherImages,
  discardUnsavedAssetMainImage,
  getAllEntriesForCreateAndEdit,
  getAsset,
  updateAsset,
  uploadAssetMainImage,
} from "~/modules/asset/service.server";
import { getPrimaryLocation } from "~/modules/asset/utils";
import {
  fillAssetFormDataFromModel,
  getAssetModelDefaults,
} from "~/modules/asset-model/defaults.server";
import { getAssetModels } from "~/modules/asset-model/service.server";

import {
  getActiveCustomFields,
  getAssetCustomFieldValues,
} from "~/modules/custom-field/service.server";
import { buildTagsSet } from "~/modules/tag/service.server";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import { extractBarcodesFromFormData } from "~/utils/barcode-form-data.server";
import {
  extractCustomFieldValuesFromPayload,
  mergedSchema,
  storedCustomFieldTexts,
  toCustomFieldZodSchema,
} from "~/utils/custom-fields";
import { sendNotification } from "~/utils/emitter/send-notification.server";
import { makeShelfError } from "~/utils/error";
import {
  assertIsPost,
  payload,
  error,
  getCurrentSearchParams,
  getParams,
  getRefererPathExcludingSelf,
  parseData,
  safeRedirect,
} from "~/utils/http.server";
import { userCanReinstateAssets } from "~/utils/org-validation.server";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";

export type AssetEditLoaderData = typeof loader;

export async function loader({ context, request, params }: LoaderFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;
  const { assetId: id } = getParams(params, z.object({ assetId: z.string() }), {
    additionalData: { userId },
  });

  try {
    const { organizationId, currentOrganization, userOrganizations } =
      await requirePermission({
        userId,
        request,
        entity: PermissionEntity.asset,
        action: PermissionAction.update,
      });

    const asset = await getAsset({
      organizationId,
      id,
      include: {
        tags: true,
        customFields: true,
        assetKits: {
          select: {
            kit: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
        // Pull the primary placement so the edit form can pre-fill the
        // location picker. `assetKitId` rides along so the loader can
        // count manual placements from these rows (see below).
        assetLocations: {
          select: {
            assetKitId: true,
            location: { select: { id: true } },
          },
        },
        barcodes: {
          select: {
            id: true,
            type: true,
            value: true,
          },
        },
      },
      userOrganizations,
      request,
    });

    // Manual placements only: kit-driven rows (`assetKitId` set) follow
    // the kit. Counted from the placements `getAsset` already loaded
    // above, so the loader needs no extra query. The edit form disables
    // its Location picker when a quantity-tracked asset has more than
    // one manual placement, because a single-location save would
    // collapse them all into one.
    const manualPlacementCount = asset.assetLocations.filter(
      (placement) => placement.assetKitId === null
    ).length;

    // An archived asset is read-only (issue #382), and Save would be refused.
    // Say so before the form is filled in, and send the user back to the asset.
    if (asset.archivedAt) {
      sendNotification({
        title: "Asset is archived",
        message: archivedAssetBlockedReason({
          canReinstate: await userCanReinstateAssets({
            userId,
            organizationId,
          }),
        }),
        icon: { name: "trash", variant: "error" },
        senderId: userId,
      });
      return redirect(`/assets/${id}/overview`);
    }

    const [
      { categories, totalCategories, tags, locations, totalLocations },
      { assetModels, totalAssetModels },
    ] = await Promise.all([
      getAllEntriesForCreateAndEdit({
        request,
        organizationId,
        defaults: {
          category: asset.categoryId,
          location: getPrimaryLocation(asset)?.id ?? null,
        },
        tagUseFor: TagUseFor.ASSET,
      }),
      getAssetModels({
        organizationId,
        page: 1,
        perPage: 100,
        withCustomFieldDefaults: true,
        includeId: asset.assetModelId,
      }),
    ]);

    const searchParams = getCurrentSearchParams(request);

    const customFields = await getActiveCustomFields({
      organizationId,
      category: searchParams.get("category") ?? asset.categoryId,
    });

    const header: HeaderData = {
      title: `Edit | ${asset.title}`,
      subHeading: asset.id,
    };

    return payload({
      asset,
      manualPlacementCount,
      header,
      categories,
      totalCategories,
      tags,
      totalTags: tags.length,
      locations,
      totalLocations,
      assetModels,
      totalAssetModels,
      currency: currentOrganization?.currency,
      customFields,
      referer: getRefererPathExcludingSelf(request),
    });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, id });
    throw data(error(reason), { status: reason.status });
  }
}

export const meta: MetaFunction<typeof loader> = ({ data }) => [
  { title: data ? appendToMetaTitle(data.header.title) : "" },
];

export const handle = {
  breadcrumb: () => "single",
};

export async function action({ context, request, params }: ActionFunctionArgs) {
  const authSession = context.getSession();
  const { userId } = authSession;
  const { assetId: id } = getParams(params, z.object({ assetId: z.string() }), {
    additionalData: { userId },
  });

  try {
    assertIsPost(request);

    const { organizationId, canUseBarcodes } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.asset,
      action: PermissionAction.update,
    });

    const clonedRequest = request.clone();
    const formData = await clonedRequest.formData();

    /**
     * Moving the asset onto a model fills its empty fields from the model's
     * defaults. Filled before validation, so the category decides which custom
     * fields load and a required field the model fills passes. A field the
     * saved asset already holds is never filled, even if the form left it
     * blank.
     */
    const joiningModelId = formData.get("assetModelId");
    if (typeof joiningModelId === "string" && joiningModelId) {
      const saved = await db.asset.findFirst({
        where: { id, organizationId, archivedAt: null },
        select: {
          assetModelId: true,
          categoryId: true,
          valuation: true,
          customFields: { select: { customFieldId: true } },
        },
      });
      const model =
        saved && saved.assetModelId !== joiningModelId
          ? await getAssetModelDefaults({
              assetModelId: joiningModelId,
              organizationId,
            })
          : null;
      if (saved && model) {
        fillAssetFormDataFromModel({
          formData,
          model,
          stored: {
            categoryId: saved.categoryId,
            valuation: saved.valuation,
            customFieldIdsWithValue: new Set(
              saved.customFields.map((value) => value.customFieldId)
            ),
          },
        });
      }
    }

    // Fields load for the category the asset is saved with: the submitted
    // one, after the model fill above. The URL's `?category=` only drives the
    // form and can lag behind a category the model filled.
    const customFields = await getActiveCustomFields({
      organizationId,
      category: formData.get("category") as string | null,
    });

    // A Link field may still hold a value saved before it became a Link
    // field; submitted unchanged, it is kept as stored instead of refused.
    const linkFieldIds = customFields
      .filter((field) => field.format === CustomFieldFormat.LINK)
      .map((field) => field.id);
    const storedValues = storedCustomFieldTexts(
      linkFieldIds.length > 0
        ? await getAssetCustomFieldValues({
            assetId: id,
            organizationId,
            customFieldIds: linkFieldIds,
          })
        : []
    );

    const FormSchema = mergedSchema({
      baseSchema: NewAssetFormSchema,
      customFields: customFields.map(toCustomFieldZodSchema),
      storedValues,
    });

    const parsedData = parseData(formData, FormSchema, {
      additionalData: { userId, organizationId },
    });

    const customFieldsValues = extractCustomFieldValuesFromPayload({
      payload: parsedData,
      customFieldDef: customFields,
      storedValues,
    });

    /**
     * A new main image is stored here but saved on the asset only by the
     * `updateAsset` call below, in the same write as every other field.
     * `updateAsset` can still refuse the edit (kit-managed location, a pool
     * placed at several locations, quantity over pool, barcode gating,
     * preferred-barcode membership), and the edit must be all-or-nothing: a
     * refused save keeps the old image, and the old image files are removed
     * only once the save succeeds.
     */
    const uploadedImage = await uploadAssetMainImage({
      request,
      assetId: id,
      userId: authSession.userId,
      organizationId,
    });

    /**
     * "Use the model's image instead" / "Remove image": drops the asset's own
     * image so `resolveAssetImage` falls through to its model's cover image,
     * or to the placeholder when it has no model. Saved in the same
     * `updateAsset` call for the same reason as the upload: the URL is a
     * signed one-way pointer, so a clear saved before a refusal could not be
     * undone.
     *
     * Suppressed when this same submit uploaded a replacement, so "clear +
     * upload" keeps the upload.
     */
    const shouldClearImage =
      formData.get("clearMainImage") === "true" && !uploadedImage;

    const {
      title,
      description,
      category,
      assetModelId,
      newLocationId,
      currentLocationId,
      valuation,
      preferredBarcodeId,
      addAnother,
      redirectTo,
      quantity,
      minQuantity,
      consumptionType,
      unitOfMeasure,
    } = parsedData;

    /** This checks if tags are passed and build the  */
    const tags = buildTagsSet(parsedData.tags);

    /**
     * Barcodes are only read when the workspace holds the add-on. Without it
     * the form has no barcode section, so `undefined` leaves the asset's
     * existing barcodes untouched: `updateAsset` only reconciles a list it is
     * given, and an empty list would read as "remove every barcode".
     */
    const barcodes = canUseBarcodes
      ? extractBarcodesFromFormData(formData)
      : undefined;

    try {
      await updateAsset({
        id,
        title,
        description,
        categoryId: category ? category : "uncategorized",
        assetModelId: assetModelId || null,
        tags,
        newLocationId,
        currentLocationId,
        userId: authSession.userId,
        customFieldsValues,
        barcodes,
        // Only honor preferredBarcodeId when the org has the barcode add-on.
        // The UI hides the selector otherwise; this is defense-in-depth.
        preferredBarcodeId: canUseBarcodes ? preferredBarcodeId : undefined,
        valuation,
        organizationId,
        request,
        quantity,
        minQuantity,
        consumptionType,
        unitOfMeasure,
        // Saved inside updateAsset's transaction, see `uploadedImage`.
        ...(uploadedImage && {
          mainImage: uploadedImage.mainImage,
          mainImageExpiration: uploadedImage.mainImageExpiration,
          thumbnailImage: uploadedImage.thumbnailImage,
        }),
        // Nulled inside updateAsset's transaction, see `shouldClearImage`.
        ...(shouldClearImage && {
          mainImage: null,
          mainImageExpiration: null,
          thumbnailImage: null,
        }),
      });
    } catch (cause) {
      if (uploadedImage) {
        await discardUnsavedAssetMainImage({
          assetId: id,
          organizationId,
          upload: uploadedImage,
        });
      }
      throw cause;
    }

    if (uploadedImage) {
      await deleteOtherImages({
        userId: authSession.userId,
        assetId: id,
        data: { path: uploadedImage.path },
      });
    }

    sendNotification({
      title: "Asset updated",
      message: "Your asset has been updated successfully",
      icon: { name: "success", variant: "success" },
      senderId: authSession.userId,
    });

    if (addAnother) {
      return redirect(`/assets/new`);
    }

    // If redirectTo is provided, redirect back to previous page
    // Otherwise stay on current page (e.g., when opened in new tab)
    if (redirectTo) {
      return redirect(safeRedirect(redirectTo, `/assets/${id}`));
    }

    return payload({ success: true });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, id });
    return data(error(reason), { status: reason.status });
  }
}

export default function AssetEditPage() {
  const title = useAtomValue(dynamicTitleAtom);
  const { asset, referer, manualPlacementCount } =
    useLoaderData<typeof loader>();
  const tags = useMemo(
    () => asset.tags?.map((tag) => ({ label: tag.name, value: tag.id })) || [],
    [asset.tags]
  );

  return (
    <div className="relative">
      <Header
        title={
          <Button to={`/assets/${asset.id}`} variant={"inherit"}>
            {title !== "" ? title : asset.title}
          </Button>
        }
      />
      <div className=" items-top flex justify-between">
        <AssetForm
          key={asset.id}
          id={asset.id}
          sequentialId={asset.sequentialId}
          mainImage={asset.mainImage}
          thumbnailImage={asset.thumbnailImage}
          mainImageExpiration={
            asset.mainImageExpiration
              ? new Date(asset.mainImageExpiration)
              : null
          }
          title={asset.title}
          categoryId={asset.categoryId}
          assetModelId={asset.assetModelId}
          locationId={getPrimaryLocation(asset)?.id ?? null}
          manualPlacementCount={manualPlacementCount}
          description={asset.description}
          valuation={asset.valuation}
          type={asset.type}
          quantity={asset.quantity}
          minQuantity={asset.minQuantity}
          consumptionType={asset.consumptionType}
          unitOfMeasure={asset.unitOfMeasure}
          tags={tags}
          barcodes={asset.barcodes}
          preferredBarcodeId={asset.preferredBarcodeId}
          referer={referer}
        />
      </div>
    </div>
  );
}
