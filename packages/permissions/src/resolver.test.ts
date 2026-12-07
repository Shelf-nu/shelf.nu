/**
 * Tests for the pure permission resolver — the one function every
 * authorization decision in both apps resolves through.
 *
 * These live in the package rather than in either app because they describe
 * the RULE, not an app's plumbing. The app-side suites cover what is genuinely
 * theirs: the server's `UserOrganization` lookup and `ShelfError` semantics,
 * and the client adapter's delegation.
 *
 * @see ./resolver.ts
 * @see ../../../apps/webapp/app/utils/permissions/permission.validator.server.test.ts
 * @see ../../../apps/webapp/app/utils/permissions/permission.validator.client.test.ts
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { Role2PermissionMap } from "./matrix";
import type { OrganizationRole } from "./roles";
import { roleHasPermission } from "./resolver";
import { PermissionAction, PermissionEntity } from "./vocabulary";
import type { WorkspaceGrantSettings } from "./workspace-grants";

describe("roleHasPermission — ADMIN/OWNER short-circuit", () => {
  test("grants an action that appears in NO role's matrix entry", () => {
    // qr:update is the case that motivated extracting this rule: it is absent
    // from every entry, so only the short-circuit grants it. Assert the
    // premise too, so this stops being a tautology if the matrix changes.
    assert.equal(
      Role2PermissionMap.ADMIN?.[PermissionEntity.qr].includes(
        PermissionAction.update
      ),
      false
    );
    for (const role of ["ADMIN", "OWNER"]) {
      assert.equal(
        roleHasPermission({
          roles: [role],
          entity: PermissionEntity.qr,
          action: PermissionAction.update,
        }),
        true
      );
    }
  });

  test("applies when a privileged role is one of several held", () => {
    assert.equal(
      roleHasPermission({
        roles: ["BASE", "ADMIN"],
        entity: PermissionEntity.workspace,
        action: PermissionAction.delete,
      }),
      true
    );
  });

  test("beats an action array in which nothing is granted", () => {
    assert.equal(
      roleHasPermission({
        roles: ["OWNER"],
        entity: PermissionEntity.workspace,
        action: [PermissionAction.delete, PermissionAction.changeRole],
      }),
      true
    );
  });

  test("deliberately beats an unknown entity, matching pre-extraction behavior", () => {
    // why: main's `hasPermission` returned true for ADMIN/OWNER before ever
    // looking at the entity, so this is behavior-preserving, not an oversight.
    // It confers no privilege these roles do not already hold on every known
    // entity. Pinned so a future reader does not "harden" it into a change.
    assert.equal(
      roleHasPermission({
        roles: ["ADMIN"],
        entity: "not-a-real-entity" as PermissionEntity,
        action: PermissionAction.read,
      }),
      true
    );
  });
});

describe("roleHasPermission — matrix lookup", () => {
  for (const role of ["BASE", "SELF_SERVICE"] as const) {
    test(`denies ${role} booking delete and grants booking archive`, () => {
      // These members keep their list tidy by archiving (and discarding
      // drafts); deleting would erase workspace booking history that admins
      // and owners rely on.
      assert.equal(
        roleHasPermission({
          roles: [role],
          entity: PermissionEntity.booking,
          action: PermissionAction.delete,
        }),
        false
      );
      assert.equal(
        roleHasPermission({
          roles: [role],
          entity: PermissionEntity.booking,
          action: PermissionAction.archive,
        }),
        true
      );
    });
  }

  test("denies BASE an asset create and grants an asset read", () => {
    assert.equal(
      roleHasPermission({
        roles: ["BASE"],
        entity: PermissionEntity.asset,
        action: PermissionAction.create,
      }),
      false
    );
    assert.equal(
      roleHasPermission({
        roles: ["BASE"],
        entity: PermissionEntity.asset,
        action: PermissionAction.read,
      }),
      true
    );
  });

  test("grants SELF_SERVICE a booking checkout", () => {
    assert.equal(
      roleHasPermission({
        roles: ["SELF_SERVICE"],
        entity: PermissionEntity.booking,
        action: PermissionAction.checkout,
      }),
      true
    );
  });

  test("denies SELF_SERVICE a kit update but grants kit custody", () => {
    assert.equal(
      roleHasPermission({
        roles: ["SELF_SERVICE"],
        entity: PermissionEntity.kit,
        action: PermissionAction.update,
      }),
      false
    );
    assert.equal(
      roleHasPermission({
        roles: ["SELF_SERVICE"],
        entity: PermissionEntity.kit,
        action: PermissionAction.custody,
      }),
      true
    );
  });

  test("denies an entity whose action list is empty for the role", () => {
    assert.equal(
      roleHasPermission({
        roles: ["BASE"],
        entity: PermissionEntity.teamMember,
        action: PermissionAction.read,
      }),
      false
    );
  });

  test("safe-denies an unknown entity for a non-privileged role", () => {
    // This is the one deliberate improvement over main, which dereferenced
    // `undefined.includes(...)` here and surfaced a wrapped 500.
    assert.equal(
      roleHasPermission({
        roles: ["BASE"],
        entity: "not-a-real-entity" as PermissionEntity,
        action: PermissionAction.read,
      }),
      false
    );
  });
});

describe("roleHasPermission — action arrays (any-match)", () => {
  test("grants when one of several actions is held", () => {
    assert.equal(
      roleHasPermission({
        roles: ["BASE"],
        entity: PermissionEntity.asset,
        // create denied, read granted
        action: [PermissionAction.create, PermissionAction.read],
      }),
      true
    );
  });

  test("denies when none of the actions is held", () => {
    assert.equal(
      roleHasPermission({
        roles: ["BASE"],
        entity: PermissionEntity.asset,
        action: [PermissionAction.create, PermissionAction.delete],
      }),
      false
    );
  });

  test("denies an empty action array for a non-privileged role", () => {
    assert.equal(
      roleHasPermission({
        roles: ["BASE"],
        entity: PermissionEntity.asset,
        action: [],
      }),
      false
    );
  });
});

describe("roleHasPermission — absent or unknown roles", () => {
  test("denies undefined and empty role lists", () => {
    for (const roles of [undefined, []]) {
      assert.equal(
        roleHasPermission({
          roles,
          entity: PermissionEntity.asset,
          action: PermissionAction.read,
        }),
        false
      );
    }
  });

  test("denies an unknown role string rather than throwing", () => {
    // why: roles arrive from session/API data, so a stale or renamed role can
    // reach this at runtime even though the type forbids it.
    assert.doesNotThrow(() =>
      roleHasPermission({
        roles: ["LEGACY_ROLE"],
        entity: PermissionEntity.asset,
        action: PermissionAction.read,
      })
    );
    assert.equal(
      roleHasPermission({
        roles: ["LEGACY_ROLE"],
        entity: PermissionEntity.asset,
        action: PermissionAction.read,
      }),
      false
    );
  });
});

describe("roleHasPermission — reports entity", () => {
  test("denies BASE and SELF_SERVICE both read and export", () => {
    // Reports aggregate org-wide custody, booking and value data. The
    // sidebar never offers them below ADMIN, and the server matrix must
    // agree — an empty action list, not a missing entry.
    for (const role of ["BASE", "SELF_SERVICE"] as const) {
      assert.deepEqual(
        Role2PermissionMap[role]?.[PermissionEntity.reports],
        []
      );
      for (const action of [PermissionAction.read, PermissionAction.export]) {
        assert.equal(
          roleHasPermission({
            roles: [role],
            entity: PermissionEntity.reports,
            action,
          }),
          false
        );
      }
    }
  });

  test("grants ADMIN and OWNER read and export", () => {
    for (const role of ["ADMIN", "OWNER"] as const) {
      // The resolver grants these roles everything via the short-circuit, so
      // assert the matrix rows directly too — the role-matrix contract must
      // hold even for readers that consult the map without the resolver.
      const entry = Role2PermissionMap[role]?.[PermissionEntity.reports] ?? [];
      assert.equal(entry.includes(PermissionAction.read), true);
      assert.equal(entry.includes(PermissionAction.export), true);
      for (const action of [PermissionAction.read, PermissionAction.export]) {
        assert.equal(
          roleHasPermission({
            roles: [role],
            entity: PermissionEntity.reports,
            action,
          }),
          true
        );
      }
    }
  });
});

describe("MANAGER matrix row", () => {
  // The role holds no allow-all shortcut, so every answer comes from its row.
  const can = (entity: string, action: string) =>
    roleHasPermission({
      roles: ["MANAGER"],
      entity: entity as PermissionEntity,
      action: action as PermissionAction,
    });

  test("runs every booking", () => {
    for (const action of [
      "create",
      "read",
      "update",
      "delete",
      "checkout",
      "checkin",
      "archive",
      "manage-assets",
      "manage-kits",
      "cancel",
      "extend",
      "export",
      "approve",
    ]) {
      assert.equal(can("booking", action), true, action);
    }
  });

  test("decides booking requests; the requesting roles cannot", () => {
    assert.equal(can("booking", "approve"), true);
    for (const role of ["SELF_SERVICE", "BASE"]) {
      assert.equal(
        roleHasPermission({
          roles: [role as OrganizationRole],
          entity: "booking" as PermissionEntity,
          action: "approve" as PermissionAction,
        }),
        false,
        role
      );
    }
  });

  test("runs every audit, like an Administrator", () => {
    for (const action of ["create", "read", "update", "delete", "archive"]) {
      assert.equal(can("audit", action), true, `audit:${action}`);
    }
    for (const action of ["create", "read", "update", "delete"]) {
      assert.equal(can("auditNote", action), true, `auditNote:${action}`);
    }
  });

  test("assigns custody but does not edit the catalogue", () => {
    assert.equal(can("asset", "custody"), true);
    assert.equal(can("kit", "custody"), true);
    for (const entity of ["asset", "kit"]) {
      for (const action of ["create", "update", "delete", "import", "export"]) {
        assert.equal(can(entity, action), false, `${entity}:${action}`);
      }
    }
    for (const entity of ["category", "tag", "customField", "locationNote"]) {
      assert.equal(can(entity, "read"), false, entity);
    }
    assert.equal(can("location", "read"), true);
    assert.equal(can("location", "update"), false);
  });

  test("manages non-registered members but not the team", () => {
    assert.equal(can("nonRegisteredMember", "create"), true);
    assert.equal(can("nonRegisteredMember", "update"), true);
    assert.equal(can("nonRegisteredMember", "delete"), false);
    assert.equal(can("nonRegisteredMember", "import"), false);
    assert.equal(can("teamMember", "read"), true);
    for (const action of ["create", "update", "delete", "change-role"]) {
      assert.equal(can("teamMember", action), false, action);
    }
  });

  test("has no workspace, billing, reports or dashboard access", () => {
    for (const entity of [
      "workspace",
      "generalSettings",
      "subscription",
      "emailSettings",
      "reports",
      "dashboard",
      "teamMemberNote",
    ]) {
      assert.equal(can(entity, "read"), false, entity);
    }
  });
});

describe("roleHasPermission: taking an asset out of service", () => {
  const ON: WorkspaceGrantSettings = { managersCanEditAssets: true };
  const OFF: WorkspaceGrantSettings = { managersCanEditAssets: false };
  const mayTakeOutOfService = (
    roles: OrganizationRole[],
    workspace?: WorkspaceGrantSettings | null
  ) =>
    roleHasPermission({
      roles,
      entity: PermissionEntity.asset,
      action: PermissionAction.outOfService,
      workspace,
    });

  test("a Manager may, whatever the 'Managers can edit assets' switch says", () => {
    assert.equal(mayTakeOutOfService(["MANAGER"], OFF), true);
    assert.equal(mayTakeOutOfService(["MANAGER"], ON), true);
    assert.equal(mayTakeOutOfService(["MANAGER"], null), true);
  });

  test("an Owner or an Administrator may", () => {
    for (const role of ["OWNER", "ADMIN"] as const) {
      assert.equal(mayTakeOutOfService([role], OFF), true, role);
    }
  });

  test("Base and Self service members may not, with the switch on or off", () => {
    for (const role of ["BASE", "SELF_SERVICE"] as const) {
      assert.equal(mayTakeOutOfService([role], OFF), false, role);
      assert.equal(mayTakeOutOfService([role], ON), false, role);
    }
  });

  test("is asked by its wire value, on assets only", () => {
    // The companion passes the action as its string value.
    assert.equal(
      roleHasPermission({
        roles: ["MANAGER"],
        entity: "asset",
        action: "out-of-service",
      }),
      true
    );
    // A kit has no out-of-service state of its own.
    assert.equal(
      roleHasPermission({
        roles: ["MANAGER"],
        entity: "kit",
        action: "out-of-service",
      }),
      false
    );
  });
});

describe("roleHasPermission: problem reports", () => {
  test("every role may report an issue, without the general note grant", () => {
    const roles: OrganizationRole[] = [
      "OWNER",
      "ADMIN",
      "MANAGER",
      "SELF_SERVICE",
      "BASE",
    ];
    for (const role of roles) {
      assert.equal(
        roleHasPermission({
          roles: [role],
          entity: PermissionEntity.problemReport,
          action: PermissionAction.create,
        }),
        true,
        role
      );
    }
    for (const role of ["SELF_SERVICE", "BASE"] as const) {
      assert.equal(
        roleHasPermission({
          roles: [role],
          entity: PermissionEntity.note,
          action: PermissionAction.create,
        }),
        false,
        role
      );
    }
  });

  test("only the roles that are emailed a report may read and resolve reports", () => {
    for (const action of [PermissionAction.read, PermissionAction.update]) {
      for (const role of ["OWNER", "ADMIN", "MANAGER"] as const) {
        assert.equal(
          roleHasPermission({
            roles: [role],
            entity: PermissionEntity.problemReport,
            action,
          }),
          true,
          `${role} ${action}`
        );
      }
      for (const role of ["SELF_SERVICE", "BASE"] as const) {
        assert.equal(
          roleHasPermission({
            roles: [role],
            entity: PermissionEntity.problemReport,
            action,
          }),
          false,
          `${role} ${action}`
        );
      }
    }
  });
});
