import type { Prisma } from "@prisma/client";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { data, redirect, useLoaderData, useNavigation } from "react-router";
import { z } from "zod";
import { Form } from "~/components/custom-form";
import { UserXIcon } from "~/components/icons/library";
import { Button } from "~/components/shared/button";
import { db } from "~/database/db.server";
import { useRoleAccess } from "~/hooks/use-role-access";
import { getAsset } from "~/modules/asset/service.server";
import { isQuantityTracked } from "~/modules/asset/utils";
import { assetReleasedMessage } from "~/modules/custody/release-messages";
import { lookUpReleaseWording } from "~/modules/custody/release-wording-lookup.server";
import { releaseCustody } from "~/modules/custody/service.server";
import { getPrimaryCustody, hasCustody } from "~/modules/custody/utils";
import { createNote } from "~/modules/note/service.server";
import { getUserByID } from "~/modules/user/service.server";
import styles from "~/styles/layout/custom-modal.css?url";
import { appendToMetaTitle } from "~/utils/append-to-meta-title";
import { sendNotification } from "~/utils/emitter/send-notification.server";
import { makeShelfError, ShelfError } from "~/utils/error";
import { isFormProcessing } from "~/utils/form";
import { payload, error, getParams, parseData } from "~/utils/http.server";
import {
  wrapCustodianForNote,
  wrapNameForNote,
  wrapUserLinkForNote,
} from "~/utils/markdoc-wrappers";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { requirePermission } from "~/utils/roles.server";
import { resolveTeamMemberName } from "~/utils/user";

export const meta = () => [{ title: appendToMetaTitle("Release custody") }];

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
      action: PermissionAction.custody,
    });

    const asset = await getAsset({
      id: assetId,
      organizationId,
      userOrganizations,
      request,
      include: {
        custody: {
          select: {
            custodian: {
              select: {
                id: true,
                name: true,
                user: {
                  select: {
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
      },
    });

    /**
     * Quantity-tracked assets use the quantity-aware release flow
     * on the asset overview page, not this modal.
     */
    if (isQuantityTracked(asset)) {
      return redirect(`/assets/${assetId}`);
    }

    if (!hasCustody(asset.custody)) {
      return redirect(`/assets/${assetId}`);
    }

    /** Get the primary custody record to display in the modal */
    const primaryCustody = getPrimaryCustody(asset.custody);

    return payload({
      showModal: true,
      custody: primaryCustody,
      asset: { title: asset.title },
    });
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, assetId });
    throw data(error(reason), { status: reason.status });
  }
}

export const action = async ({
  context,
  request,
  params,
}: ActionFunctionArgs) => {
  const authSession = context.getSession();
  const { userId } = authSession;
  const { assetId } = getParams(params, z.object({ assetId: z.string() }), {
    additionalData: { userId },
  });

  try {
    const { access, organizationId, userOrganizations } =
      await requirePermission({
        userId,
        request,
        entity: PermissionEntity.asset,
        action: PermissionAction.custody,
      });
    const assignsSelfOnly = access.custody.assign === "self";

    const user = await getUserByID(userId, {
      select: {
        id: true,
        firstName: true,
        lastName: true,
        displayName: true,
      } satisfies Prisma.UserSelect,
    });

    const assetWithCustody = await getAsset({
      id: assetId,
      organizationId,
      userOrganizations,
      request,
      include: {
        custody: {
          select: {
            custodian: {
              select: {
                id: true,
                name: true,
                userId: true,
                user: {
                  select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    displayName: true,
                  },
                },
              },
            },
          },
        },
      },
    });
    /**
     * Block quantity-tracked assets — they must use the
     * quantity-aware release flow, not this generic one.
     */
    if (isQuantityTracked(assetWithCustody)) {
      throw new ShelfError({
        cause: null,
        title: "Action not allowed",
        message:
          "Quantity-tracked assets must have custody released individually through the quantity release flow.",
        additionalData: { userId, assetId },
        label: "Assets",
        status: 400,
        shouldBeCaptured: false,
      });
    }

    const custodyRecord = getPrimaryCustody(assetWithCustody.custody);

    // Pass activity event data to releaseCustody for atomic recording. The
    // caller's custody scope is enforced inside releaseCustody so web and
    // mobile share one implementation.
    const asset = await releaseCustody({
      assetId,
      organizationId,
      userId,
      custodyAssign: access.custody.assign,
      activityEvent: {
        actorUserId: userId,
        teamMemberId: custodyRecord?.custodian?.id,
        targetUserId: custodyRecord?.custodian?.user?.id,
      },
    });

    if (!hasCustody(asset.custody)) {
      const formData = await request.formData();
      const { custodianName } = parseData(
        formData,
        z.object({
          custodianName: z.string(),
        }),
        {
          additionalData: { userId, assetId },
        }
      );

      const custodianDisplayName =
        custodyRecord?.custodian?.name?.trim() || custodianName.trim();
      const custodianDisplay = custodyRecord?.custodian
        ? wrapCustodianForNote({
            teamMember: {
              name: custodianDisplayName,
              user: custodyRecord.custodian.user,
            },
          })
        : // Free-form fallback name: a value someone typed, never a link.
          wrapNameForNote(custodianDisplayName);
      const actor = wrapUserLinkForNote(user);
      const content = assignsSelfOnly
        ? `${actor} released their custody.`
        : `${actor} released ${custodianDisplay}'s custody.`;

      /** Once the asset is updated, we create the note */
      await createNote({
        content,
        type: "UPDATE",
        userId: asset.userId,
        assetId: asset.id,
        organizationId,
      });

      // Read only now that the release has committed, and only for the
      // wording: whether the asset is out of service never decides whether
      // its custody is released.
      const outOfService = await lookUpReleaseWording(
        async () =>
          Boolean(
            (
              await db.asset.findFirst({
                // eslint-disable-next-line local-rules/require-archived-at-check-on-asset-queries -- why: words the toast for the asset this request released, whatever its archive state
                where: { id: assetId, organizationId },
                select: { outOfServiceAt: true },
              })
            )?.outOfServiceAt
          ),
        { userId, assetId }
      );

      sendNotification({
        title: `'${asset.title}' is no longer in custody of '${custodianDisplayName}'`,
        message: assetReleasedMessage(outOfService),
        icon: { name: "success", variant: "success" },
        senderId: userId,
      });
    }

    return redirect(`/assets/${assetId}`);
  } catch (cause) {
    const reason = makeShelfError(cause, { userId, assetId });
    return data(error(reason), { status: reason.status });
  }
};

export function links() {
  return [{ rel: "stylesheet", href: styles }];
}

export default function Custody() {
  const { custody, asset } = useLoaderData<typeof loader>();
  const transition = useNavigation();
  const disabled = isFormProcessing(transition.state);

  const assignsSelfOnly = useRoleAccess().custody.assign === "self";

  return (
    <>
      <div className="modal-content-wrapper">
        <div className="mb-4 inline-flex items-center justify-center rounded-full border-8 border-solid border-primary-50 bg-primary-100 p-2 text-primary-600">
          <UserXIcon />
        </div>
        <div className="mb-5">
          <h4>Release custody of asset</h4>
          <p>
            Are you sure you want to release{" "}
            {assignsSelfOnly ? (
              "your"
            ) : (
              <span className="font-medium">
                {custody?.custodian
                  ? resolveTeamMemberName({
                      name: custody.custodian.name,
                      user: custody.custodian.user,
                    })
                  : ""}
                's'
              </span>
            )}{" "}
            custody over <span className="font-medium">{asset.title}</span>?
          </p>
        </div>
        <div className="">
          <Form method="post" className="flex w-full gap-3">
            <input
              type="hidden"
              name="custodianName"
              value={
                custody?.custodian
                  ? resolveTeamMemberName({
                      name: custody.custodian.name,
                      user: custody.custodian.user,
                    })
                  : ""
              }
            />
            <Button
              to=".."
              variant="secondary"
              width="full"
              disabled={disabled}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              width="full"
              type="submit"
              disabled={disabled}
            >
              Confirm
            </Button>
          </Form>
        </div>
      </div>
    </>
  );
}
