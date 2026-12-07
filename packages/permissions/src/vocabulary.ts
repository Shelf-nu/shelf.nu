/**
 * `@shelf/permissions` — the permission vocabulary.
 *
 * The two enums every authorization decision is expressed in. String values
 * are the lookup keys used by the matrix, so a member and its value must
 * change together or not at all.
 */

/**
 * Every action a role can be granted on an entity. String values are the
 * stable wire/lookup keys — renaming one silently changes matrix lookups, so
 * change the member name and the value together or not at all.
 */
export enum PermissionAction {
  create = "create",
  read = "read",
  update = "update",
  delete = "delete",
  checkout = "checkout",
  checkin = "checkin",
  // Approving a booking reservation request. MANAGER holds it through the
  // matrix; ADMIN/OWNER through the resolver short-circuit.
  approve = "approve",
  export = "export",
  import = "import",
  archive = "archive",
  // Taking an asset out of service and putting it back in service. MANAGER
  // holds it through the matrix; ADMIN/OWNER through the resolver
  // short-circuit. No workspace switch grants it.
  outOfService = "out-of-service",
  cancel = "cancel",
  extend = "extend",
  manageAssets = "manage-assets",
  custody = "custody",
  manageKits = "manage-kits",
  changeRole = "change-role",
}
/**
 * Every resource a permission can be checked against. Each role's matrix
 * entry must list ALL of these (the `Record<PermissionEntity, …>` below makes
 * that a compile error rather than a runtime `undefined` lookup).
 */
export enum PermissionEntity {
  asset = "asset",
  assetIndexSettings = "assetIndexSettings",
  qr = "qr",
  booking = "booking",
  bookingNote = "bookingNote",
  tag = "tag",
  category = "category",
  location = "location",
  locationNote = "locationNote",
  customField = "customField",
  workspace = "workspace",
  teamMember = "teamMember",
  teamMemberProfile = "teamMemberProfile",
  dashboard = "dashboard",
  generalSettings = "generalSettings",
  workingHours = "workingHours",
  subscription = "subscription",
  kit = "kit",
  note = "note",
  scan = "scan",
  custody = "custody",
  assetReminders = "assetReminders",
  audit = "audit",
  auditNote = "auditNote",
  /** Org-wide analytics under `/reports` — pages, CSV and PDF exports. */
  reports = "reports",
  teamMemberNote = "teamMemberNote",
  /** Non-registered team members (people without an account), managed under Settings -> Team. */
  nonRegisteredMember = "nonRegisteredMember",
  assetModel = "assetModel",
  emailSettings = "emailSettings",
  userData = "user-data", // This is for the user to load their own data.
  update = "update",
  commandPaletteSearch = "command-palette-search",
  /**
   * "Report an issue" on an asset. `create` sends a report (every role);
   * `read` lists reports and `update` resolves or reopens one (the people
   * who run the workspace).
   */
  problemReport = "problemReport",
}
