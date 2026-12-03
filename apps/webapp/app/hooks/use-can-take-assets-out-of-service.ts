/**
 * Whether the current member can take assets out of service and put them back.
 *
 * Gates the two actions on the client: the items in the asset page's Actions
 * menu, the "Put back in service" button on the asset page's out-of-service
 * card, and the two bulk-menu items with their dialogs. Seeing the state is
 * not gated: every role that sees an asset sees it.
 *
 * The grant is `asset: out-of-service`, the one the server enforces on the
 * asset page's two intents and on `POST /api/assets/bulk-out-of-service`.
 * OWNER and ADMIN hold it through the allow-all short-circuit, MANAGER through
 * the matrix (not through the "Managers can edit assets" switch), and BASE and
 * SELF_SERVICE do not hold it.
 *
 * @returns `true` when the member holds `asset: out-of-service`, `false`
 *   otherwise (including while the layout data is still loading)
 */
import { useOrganizationRoles } from "~/hooks/use-organization-roles";
import {
  PermissionAction,
  PermissionEntity,
} from "~/utils/permissions/permission.data";
import { userHasPermission } from "~/utils/permissions/permission.validator.client";

export function useCanTakeAssetsOutOfService(): boolean {
  const roles = useOrganizationRoles();

  return userHasPermission({
    roles,
    entity: PermissionEntity.asset,
    action: PermissionAction.outOfService,
  });
}
