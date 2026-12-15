import { data, type LoaderFunctionArgs } from "react-router";
import { z } from "zod";
import { extractStoragePath } from "~/components/assets/asset-image/utils";
import { db } from "~/database/db.server";
import { getSupabaseAdmin } from "~/integrations/supabase/client";
import { isStorageObjectNotFound } from "~/modules/asset/service.server";
import { ShelfError } from "~/utils/error";
import { payload, parseData } from "~/utils/http.server";
import { Logger } from "~/utils/logger";
import { oneDayFromNow } from "~/utils/one-week-from-now";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";
import { createSignedUrl, uploadFile } from "~/utils/storage.server";

const THUMBNAIL_SIZE = 108;

/**
 * Generates a thumbnail for an asset if missing, with proper handling for existing files
 */
async function generateThumbnailIfMissing(asset: {
  id: string;
  mainImage: string | null;
  thumbnailImage: string | null;
  userId: string;
}): Promise<string | null> {
  if (asset.thumbnailImage || !asset.mainImage) {
    return asset.thumbnailImage;
  }

  try {
    // Extract the original filename from the mainImage URL using the consistent function
    const originalPath = extractStoragePath(asset.mainImage, "assets");

    if (!originalPath) {
      Logger.error(
        new ShelfError({
          cause: null,
          message: `Could not extract image path for asset ${asset.id}`,
          additionalData: { assetId: asset.id, imagePath: asset.mainImage },
          label: "Assets",
        })
      );
      return null;
    }

    // Download the original image from Supabase
    const { data: originalFile, error: downloadError } =
      await getSupabaseAdmin().storage.from("assets").download(originalPath);

    if (downloadError) {
      Logger.error(
        new ShelfError({
          cause: downloadError,
          message: `Error downloading image for asset ${asset.id}: ${downloadError.message}`,
          additionalData: { assetId: asset.id, originalPath },
          label: "Assets",
        })
      );

      return null;
    }

    // Convert to AsyncIterable for the uploadFile function
    const arrayBuffer = await originalFile.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // Create an async iterable from the buffer - use a proper async generator
    const createAsyncIterable = async function* () {
      await Promise.resolve(); // Add await to satisfy eslint
      yield new Uint8Array(buffer);
    };

    // Generate thumbnail filename
    let thumbnailPath: string;

    // Check if the file has an extension
    if (originalPath.includes(".")) {
      // File has extension, replace before the extension
      thumbnailPath = originalPath.replace(/(\.[^.]+)$/, "-thumbnail$1");
    } else {
      // File has no extension, just append -thumbnail
      thumbnailPath = `${originalPath}-thumbnail`;
    }

    // Try to upload thumbnail, but handle the case where it already exists
    let uploadResult: string | { originalPath: string; thumbnailPath: string };

    try {
      // Create and upload thumbnail
      uploadResult = await uploadFile(createAsyncIterable(), {
        filename: thumbnailPath,
        contentType: originalFile.type,
        bucketName: "assets",
        resizeOptions: {
          width: THUMBNAIL_SIZE,
          height: THUMBNAIL_SIZE,
          fit: "cover",
          withoutEnlargement: true,
        },
        upsert: true,
      });
    } catch (uploadError: any) {
      // Check if it's a duplicate error (file already exists)
      if (
        uploadError?.cause?.statusCode === "409" ||
        uploadError?.cause?.error === "Duplicate" ||
        (uploadError?.message && uploadError.message.includes("already exists"))
      ) {
        // File already exists in storage, so we can just create a signed URL for it
        Logger.info(
          `Thumbnail already exists for asset ${asset.id}, creating signed URL for existing file`,
          { assetId: asset.id, thumbnailPath }
        );

        // Create signed URL for the existing thumbnail
        const thumbnailSignedUrl = await createSignedUrl({
          filename: thumbnailPath,
          bucketName: "assets",
        });

        return thumbnailSignedUrl;
      }

      // If it's a different error, re-throw it
      throw uploadError;
    }

    // Create signed URL for the thumbnail
    const thumbnailSignedUrl = await createSignedUrl({
      filename:
        typeof uploadResult === "string"
          ? uploadResult
          : uploadResult.originalPath,
      bucketName: "assets",
    });

    return thumbnailSignedUrl;
  } catch (error) {
    Logger.error(
      new ShelfError({
        cause: error,
        message: `Error generating thumbnail for asset ${asset.id}`,
        additionalData: { assetId: asset.id, userId: asset.userId },
        label: "Assets",
      })
    );
    return null;
  }
}

export async function loader({ request, context }: LoaderFunctionArgs) {
  const url = new URL(request.url);
  const authSesssion = context.getSession();
  const { userId } = authSesssion;

  try {
    // Only `assetId` is read from the query, and only it reaches the parser
    // and the error log. The file to sign always comes from the asset row
    // below, never from the request.
    const { assetId } = parseData(
      { assetId: url.searchParams.get("assetId") ?? undefined },
      z.object({ assetId: z.string() })
    );

    // Validate user has permission to access assets in their organization
    const { organizationId } = await requirePermission({
      userId,
      request,
      entity: PermissionEntity.asset,
      action: PermissionAction.read,
    });

    // Get asset details with organization scoping to prevent cross-tenant access
    // Use findUnique instead of findUniqueOrThrow to handle deleted assets gracefully
    const asset = await db.asset.findUnique({
      // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: image refresh for the asset's own pages, which stay visible for archived assets
      where: { id: assetId, organizationId },
      select: {
        id: true,
        mainImage: true,
        thumbnailImage: true,
      },
    });

    // If asset doesn't exist (was deleted), return gracefully without error
    // This is an expected scenario when asset is deleted while page is still open
    if (!asset) {
      return data(payload({ asset: null }));
    }

    // Nothing stored means nothing to re-sign. Writing anyway would put `null`
    // over an image uploaded since this row was read.
    if (!asset.mainImage && !asset.thumbnailImage) {
      return data(payload({ asset }));
    }

    // Sign the file the asset row names, scoped to the caller's organization
    // above. The bucket is signed with the service-role client, so a path
    // taken from anywhere else would grant access to any workspace's files.
    const mainImagePath = asset.mainImage
      ? extractStoragePath(asset.mainImage, "assets")
      : null;

    let newMainImageUrl = asset.mainImage; // Default to existing URL

    if (mainImagePath) {
      try {
        // Try to create a new signed URL
        newMainImageUrl = await createSignedUrl({
          filename: mainImagePath,
          bucketName: "assets",
        });
      } catch (error) {
        if (isStorageObjectNotFound(error)) {
          // File is gone from storage — not a bug, just log quietly
          // Keep the existing URL; cleanup is a deliberate user action
          Logger.info(
            `Main image file not found in storage for asset ${assetId}, keeping existing URL`
          );
        } else {
          // Preserve shouldBeCaptured flag if it's already a ShelfError
          const shouldCapture =
            error &&
            typeof error === "object" &&
            "shouldBeCaptured" in error &&
            typeof error.shouldBeCaptured === "boolean"
              ? error.shouldBeCaptured
              : true;

          Logger.error(
            new ShelfError({
              cause: error,
              message: `Failed to refresh main image URL for asset ${assetId}`,
              additionalData: { assetId, mainImagePath, userId },
              label: "Assets",
              shouldBeCaptured: shouldCapture,
            })
          );
        }
      }
    }

    // Check if thumbnail exists and refresh it
    let thumbnailUrl = asset.thumbnailImage; // Default to existing URL

    if (asset.thumbnailImage) {
      const thumbnailPath = extractStoragePath(asset.thumbnailImage, "assets");

      if (thumbnailPath) {
        try {
          thumbnailUrl = await createSignedUrl({
            filename: thumbnailPath,
            bucketName: "assets",
          });
        } catch (error) {
          if (isStorageObjectNotFound(error)) {
            // Thumbnail file gone from storage — keep existing URL
            Logger.info(
              `Thumbnail file not found in storage for asset ${assetId}, keeping existing URL`
            );
          } else {
            // Preserve shouldBeCaptured flag if it's already a ShelfError
            const shouldCapture =
              error &&
              typeof error === "object" &&
              "shouldBeCaptured" in error &&
              typeof error.shouldBeCaptured === "boolean"
                ? error.shouldBeCaptured
                : true;

            Logger.error(
              new ShelfError({
                cause: error,
                message: `Failed to refresh thumbnail URL for asset ${assetId}`,
                additionalData: { assetId, thumbnailPath, userId },
                label: "Assets",
                shouldBeCaptured: shouldCapture,
              })
            );
          }
        }
      }
    } else if (asset.mainImage && !asset.thumbnailImage) {
      // If we have a main image but no thumbnail, try to generate one
      thumbnailUrl = await generateThumbnailIfMissing({
        id: asset.id,
        mainImage: asset.mainImage,
        thumbnailImage: asset.thumbnailImage,
        userId,
      });
    }

    // Save the new URLs only while the asset still stores the images read
    // above, so a refresh that overlaps an image change never puts the old
    // image back. A deleted asset matches nothing either.
    const { count } = await db.asset.updateMany({
      where: {
        id: assetId,
        organizationId,
        mainImage: asset.mainImage,
        thumbnailImage: asset.thumbnailImage,
      },
      data: {
        mainImage: newMainImageUrl,
        thumbnailImage: thumbnailUrl,
        mainImageExpiration: oneDayFromNow(),
      },
    });

    if (count > 0) {
      return data(
        payload({
          asset: {
            id: asset.id,
            mainImage: newMainImageUrl,
            thumbnailImage: thumbnailUrl,
          },
        })
      );
    }

    // The image changed (or the asset was deleted) since it was read: answer
    // with what is stored now.
    const current = await db.asset.findUnique({
      // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: image refresh for the asset's own pages, which stay visible for archived assets
      where: { id: assetId, organizationId },
      select: { id: true, mainImage: true, thumbnailImage: true },
    });
    return data(payload({ asset: current }));
  } catch (cause) {
    // Log the error for debugging
    Logger.error(
      new ShelfError({
        cause,
        message: "Error refreshing image.",
        label: "Assets",
        additionalData: {
          userId,
          assetId: url.searchParams.get("assetId"),
        },
      })
    );

    // Return a successful response with error flag
    return data(
      payload({
        asset: null,
        error: "Error refreshing image.",
      })
    );
  }
}
