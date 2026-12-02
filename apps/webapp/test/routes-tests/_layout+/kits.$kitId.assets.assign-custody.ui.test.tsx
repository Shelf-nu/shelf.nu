/**
 * The kit page's custody dialog calls the kit available only when it is: a
 * kit holding an out-of-service asset is not, and the action refuses it by
 * name.
 *
 * @see {@link file://../../../app/routes/_layout+/kits.$kitId.assets.assign-custody.tsx}
 */
import { OrganizationRoles } from "@prisma/client";
import { render, screen } from "@testing-library/react";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { accessFor } from "@helpers/role-access";

// why: importing the route reaches the Prisma client through its loader and
// action imports; only the component is under test, against a stubbed route
vi.mock("~/database/db.server", () => ({ db: {} }));

// why: the member's custody reach comes from the `_layout` loader; an admin
// assigns to anyone
vi.mock("~/hooks/use-role-access", () => ({
  useRoleAccess: () => accessFor([OrganizationRoles.ADMIN]),
}));

// why: the team member picker loads its options through its own fetcher
vi.mock("~/components/dynamic-select/dynamic-select", () => ({
  default: () => <div>team member picker</div>,
}));

const { default: GiveKitCustody } = await import(
  "~/routes/_layout+/kits.$kitId.assets.assign-custody"
);

/** Renders the dialog for a kit holding one member. */
function renderDialog(memberOutOfServiceAt: string | null) {
  const Stub = createRoutesStub([
    {
      path: "/kits/:kitId/assets/assign-custody",
      Component: GiveKitCustody,
      loader: () => ({
        kit: {
          id: "kit-1",
          assetKits: [
            {
              asset: {
                id: "a-1",
                title: "Lens",
                status: "AVAILABLE",
                type: "INDIVIDUAL",
                archivedAt: null,
                outOfServiceAt: memberOutOfServiceAt,
                bookingAssets: [],
              },
            },
          ],
        },
        teamMembers: [],
        totalTeamMembers: 0,
      }),
    },
  ]);
  render(<Stub initialEntries={["/kits/kit-1/assets/assign-custody"]} />);
}

describe("kit custody dialog", () => {
  it("calls a kit with every member in service available", async () => {
    renderDialog(null);

    expect(
      await screen.findByText(
        "This kit is currently available. You're about to assign custody to one of your team members. All the assets in this kit will also be assigned the same custody."
      )
    ).toBeInTheDocument();
  });

  it("does not call a kit holding an out-of-service asset available", async () => {
    renderDialog("2026-11-30T09:00:00.000Z");

    expect(
      await screen.findByText(
        "You're about to assign custody to one of your team members. All the assets in this kit will also be assigned the same custody."
      )
    ).toBeInTheDocument();
    expect(screen.queryByText(/currently available/)).not.toBeInTheDocument();
  });
});
