import type { UIMatch } from "react-router";
import { useMatches, useParams } from "react-router";
import { useUserData } from "./use-user-data";

/**
 * @description This hook checks if the current page is a user page.
 */
export function useIsUserAssetsPage(): boolean {
  const matches = useMatches() as UIMatch<any, any>[];
  const currentRoute = matches[matches.length - 1];

  // Check if route exists, has a handle with a name property
  const routeName = currentRoute?.handle?.name;

  // Check if the name is included in our user page routes
  const isUserPage =
    typeof routeName === "string" &&
    ["$userId.assets", "me.assets"].includes(routeName);

  return isUserPage;
}

/**
 * The person whose assets a user Assets tab lists: the signed-in user on
 * `/me/assets`, the `$userId` in the URL on a team member's profile.
 *
 * @returns Their user id, or `undefined` on every other page
 */
export function useUserAssetsPageHolderId(): string | undefined {
  const isUserPage = useIsUserAssetsPage();
  const { userId } = useParams();
  const user = useUserData();
  if (!isUserPage) return undefined;
  return userId ?? user?.id;
}
