import { assetsApi } from "./assets";
import { assetMutationsApi } from "./asset-mutations";
import { custodyApi } from "./custody";
import { bookingsApi } from "./bookings";
import { auditsApi } from "./audits";
import { dashboardApi } from "./dashboard";
import { kitsApi } from "./kits";
import { notificationsApi } from "./notifications";

export { onAuthError } from "./client";
export { onWorkspaceRefusal } from "./forbidden";
export { invalidateResponseCache } from "./cache";

// ── API Functions ──────────────────────────────────────

export const api = {
  ...dashboardApi,
  ...assetsApi,
  ...assetMutationsApi,
  ...custodyApi,
  ...bookingsApi,
  ...auditsApi,
  ...kitsApi,
  ...notificationsApi,
};
