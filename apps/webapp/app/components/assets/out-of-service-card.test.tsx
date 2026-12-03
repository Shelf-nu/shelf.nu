/**
 * OutOfServiceCard, the asset page's block for an out-of-service asset: it
 * prints the state in words for every role (a touch screen cannot open the
 * badge's hover card) and offers "Put back in service" only to members
 * holding `asset: out-of-service`.
 *
 * @see {@link file://./out-of-service-card.tsx}
 */
import { OrganizationRoles } from "@prisma/client";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withWorkspaceGrants } from "~/utils/permissions/member-roles";
import { OutOfServiceCard } from "./out-of-service-card";

const caller = vi.hoisted(() => ({ roles: [] as string[] }));

// why: the real hook reads the `_layout` route loader, which is not mounted
vi.mock("~/hooks/use-organization-roles", () => ({
  useOrganizationRoles: () => caller.roles,
}));

// why: the details read the viewer's time zone from the root loader, which is
// not mounted; pinned to UTC so "today" follows the pinned clock
vi.mock("~/hooks/use-format-prefs", () => ({
  useFormatPrefs: () => ({ timeZone: "UTC" }),
}));

// why: `DateS` reads the user's format preferences from the root loader;
// printing its input keeps the dates readable here
vi.mock("~/components/shared/date", () => ({
  DateS: ({ date }: { date: Date | string }) => (
    <span>{date instanceof Date ? date.toISOString() : date}</span>
  ),
}));

// why: the dialog brings its own fetcher; here the question is only whether
// the button opens it
vi.mock("./put-back-in-service-dialog", () => ({
  PutBackInServiceDialog: ({ open }: { open: boolean }) =>
    open ? <div role="dialog" aria-label="Put back in service dialog" /> : null,
}));

/** The card's focus target after a put-back, unused by these cases. */
const noTarget = () => null;

/** An asset taken out on 1 December, due back on 4 December. */
const OUT_OF_SERVICE_ASSET = {
  id: "asset-1",
  title: "ZZ Camera",
  archivedAt: null,
  outOfServiceAt: "2026-12-01T09:30:00.000Z",
  outOfServiceReason: "Lens cracked",
  outOfServiceUntil: "2026-12-04T00:00:00.000Z",
  outOfServiceBy: { displayName: "Sam Rivers", firstName: "Samuel" },
};

beforeEach(() => {
  // why: "Overdue" compares the expected-back date with today
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-05T12:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("OutOfServiceCard", () => {
  it("prints the reason, since, by whom and the overdue expected-back date to a Base member, with no button", () => {
    caller.roles = [OrganizationRoles.BASE];

    render(
      <OutOfServiceCard
        asset={OUT_OF_SERVICE_ASSET}
        focusAfterPutBack={noTarget}
      />
    );

    const card = screen.getByRole("region", { name: "Out of service" });
    expect(card).toHaveTextContent(
      "ReasonLens crackedSince2026-12-01T09:30:00.000ZBySam RiversExpected back2026-12-04Overdue"
    );
    expect(
      screen.queryByRole("button", { name: "Put back in service" })
    ).toBeNull();
  });

  it('offers a Manager "Put back in service" with "Managers can edit assets" off', () => {
    caller.roles = withWorkspaceGrants([OrganizationRoles.MANAGER], {
      managersCanEditAssets: false,
    });

    render(
      <OutOfServiceCard
        asset={OUT_OF_SERVICE_ASSET}
        focusAfterPutBack={noTarget}
      />
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Put back in service" })
    );

    expect(
      screen.getByRole("dialog", { name: "Put back in service dialog" })
    ).toBeInTheDocument();
  });

  it("starts closed when the asset is taken out again after a put-back from the card", () => {
    caller.roles = [OrganizationRoles.ADMIN];
    const inService = {
      ...OUT_OF_SERVICE_ASSET,
      outOfServiceAt: null,
      outOfServiceReason: null,
      outOfServiceUntil: null,
      outOfServiceBy: null,
    };

    const { rerender } = render(
      <OutOfServiceCard
        asset={OUT_OF_SERVICE_ASSET}
        focusAfterPutBack={noTarget}
      />
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Put back in service" })
    );
    expect(
      screen.getByRole("dialog", { name: "Put back in service dialog" })
    ).toBeInTheDocument();

    // The put-back lands: the page reloads the asset in service, the card
    // goes, and a later take-out brings it back.
    rerender(
      <OutOfServiceCard asset={inService} focusAfterPutBack={noTarget} />
    );
    rerender(
      <OutOfServiceCard
        focusAfterPutBack={noTarget}
        asset={{
          ...OUT_OF_SERVICE_ASSET,
          outOfServiceAt: "2026-12-05T10:00:00.000Z",
        }}
      />
    );

    expect(
      screen.getByRole("button", { name: "Put back in service" })
    ).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("lets a long unbroken reason wrap inside its column", () => {
    caller.roles = [OrganizationRoles.BASE];
    const reason =
      "Sent for repair https://support.example.com/tickets/RMA20261203000123456789/details";

    render(
      <OutOfServiceCard
        focusAfterPutBack={noTarget}
        asset={{ ...OUT_OF_SERVICE_ASSET, outOfServiceReason: reason }}
      />
    );

    // why: jsdom lays nothing out, so this pins the two classes that let the
    // reason's column shrink below its longest word and break that word; the
    // wrapping itself shows only in a browser
    const reasonCell = screen.getByText(reason);
    expect(reasonCell).toHaveClass("break-words");
    expect(reasonCell.parentElement).toHaveClass(
      "grid-cols-[auto_minmax(0,1fr)]"
    );
  });

  it("leaves out who did it once that member is gone", () => {
    caller.roles = [OrganizationRoles.ADMIN];

    render(
      <OutOfServiceCard
        focusAfterPutBack={noTarget}
        asset={{ ...OUT_OF_SERVICE_ASSET, outOfServiceBy: null }}
      />
    );

    expect(
      screen.getByRole("region", { name: "Out of service" })
    ).not.toHaveTextContent("By");
  });

  it("draws nothing for an asset in service or an archived one", () => {
    caller.roles = [OrganizationRoles.ADMIN];

    const { container, rerender } = render(
      <OutOfServiceCard
        focusAfterPutBack={noTarget}
        asset={{
          ...OUT_OF_SERVICE_ASSET,
          outOfServiceAt: null,
          outOfServiceReason: null,
          outOfServiceUntil: null,
          outOfServiceBy: null,
        }}
      />
    );
    expect(container).toBeEmptyDOMElement();

    rerender(
      <OutOfServiceCard
        focusAfterPutBack={noTarget}
        asset={{ ...OUT_OF_SERVICE_ASSET, archivedAt: "2026-12-02" }}
      />
    );
    expect(container).toBeEmptyDOMElement();
  });
});
