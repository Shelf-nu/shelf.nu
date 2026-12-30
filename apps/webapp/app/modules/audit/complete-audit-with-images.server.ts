import type { AuditSession, Organization, User } from "@prisma/client";
import { uploadAuditImage } from "~/modules/audit/image.service.server";
import {
  assertMayCompleteAudit,
  completeAuditSession,
} from "~/modules/audit/service.server";
import { getClientHint } from "~/utils/client-hints";

/**
 * Completes an audit session and uploads any attached images.
 * This function abstracts the logic used in both the scan page and overview page.
 *
 * @param request - The request object (will be cloned for each image upload)
 * @param auditSessionId - ID of the audit session to complete
 * @param organizationId - ID of the organization
 * @param userId - ID of the user completing the audit
 * @param canManageOthers - The user's `access.policy.audits.manageOthers`
 * @returns Promise that resolves when audit is completed
 */
export async function completeAuditWithImages({
  request,
  auditSessionId,
  organizationId,
  userId,
  canManageOthers,
}: {
  request: Request;
  auditSessionId: AuditSession["id"];
  organizationId: Organization["id"];
  userId: User["id"];
  canManageOthers: boolean;
}): Promise<void> {
  // Checked before the photos are stored, so that a caller who may not complete
  // the audit adds none to it. The completion checks again under its lock; a
  // refusal there, for an assignee added during the upload, keeps the photos on
  // the audit, which stays open.
  await assertMayCompleteAudit({
    auditSessionId,
    organizationId,
    canManageOthers,
  });

  const hints = getClientHint(request);
  // Clone the request to read formData without consuming the original
  const formData = await request.formData();

  // Extract completion note from formData
  const note = formData.get("note");
  const completionNote = typeof note === "string" ? note : undefined;

  // First, upload any images attached to the completion
  const imageUploads: Promise<unknown>[] = [];
  for (const [key, value] of formData.entries()) {
    if (key === "auditImage" && value instanceof File && value.size > 0) {
      // Create a new FormData with just this image
      const imageFormData = new FormData();
      imageFormData.append("image", value);

      // Upload the image (general audit image, not tied to specific asset)
      imageUploads.push(
        uploadAuditImage({
          request: new Request(request.url, {
            method: "POST",
            body: imageFormData,
          }),
          auditSessionId,
          organizationId,
          uploadedById: userId,
          uploadedVia: "web",
          // The rebuilt request has no cookies; keep the user's own hints.
          hints,
          auditAssetId: undefined, // General audit image
          description: "Completion image",
        })
      );
    }
  }

  // Wait for all images to upload
  await Promise.all(imageUploads);

  // Complete the audit session
  await completeAuditSession({
    sessionId: auditSessionId,
    organizationId,
    userId,
    canManageOthers,
    completionNote,
    hints,
  });
}
