/**
 * OutOfServiceCard, the Overview sidebar card for an out-of-service asset: it
 * says who took the asset out, when and why for every role (a touch screen
 * cannot open the badge's hover card), folds a long reason behind "Show
 * more", and offers "Put back in service" only to members holding
 * `asset: out-of-service`.
 *
 * @see {@link file://./out-of-service-card.tsx}
 */
import { OrganizationRoles } from "@prisma/client";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withWorkspaceGrants } from "~/utils/permissions/member-roles";
import { OutOfServiceCard } from "./out-of-service-card";

const caller = vi.hoisted(() => ({ roles: [] as string[] }));

// why: the real hook reads the `_layout` route loader, which is not mounted
vi.mock("~/hooks/use-organization-roles", () => ({
  useOrganizationRoles: () => caller.roles,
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

/**
 * The props these cases do not vary: no focus target after a put-back, the
 * bookings switch on, and an asset in no kit.
 */
const CARD_PROPS = {
  focusAfterPutBack: () => null,
  availableToBook: true,
  isKitMember: false,
};

/** An asset taken out on 1 December, expected back on 4 December. */
const OUT_OF_SERVICE_ASSET = {
  id: "asset-1",
  title: "ZZ Camera",
  archivedAt: null,
  outOfServiceAt: "2026-12-01T09:30:00.000Z",
  outOfServiceReason: "Lens cracked",
  outOfServiceUntil: "2026-12-04T00:00:00.000Z",
  outOfServiceBy: { displayName: "Sam Rivers", firstName: "Samuel" },
};

/**
 * Lays the reason out as taller than its three folded lines, which jsdom
 * cannot measure: every element reports a scroll height above its box.
 */
function reasonRunsPastThreeLines() {
  // why: jsdom lays nothing out, so both heights read 0 without this
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(120);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(60);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("OutOfServiceCard", () => {
  it("prints the reason, by whom and since when to a Base member, with no button", () => {
    caller.roles = [OrganizationRoles.BASE];

    render(<OutOfServiceCard asset={OUT_OF_SERVICE_ASSET} {...CARD_PROPS} />);

    const card = screen.getByRole("region", { name: "Out of service" });
    expect(card).toHaveTextContent(
      "Out of serviceLens crackedBy Sam Rivers on 2026-12-01T09:30:00.000Z"
    );
    expect(
      screen.queryByRole("button", { name: "Put back in service" })
    ).toBeNull();
  });

  it("says an asset whose bookings switch is off comes back not bookable", () => {
    caller.roles = [OrganizationRoles.BASE];

    render(
      <OutOfServiceCard
        asset={OUT_OF_SERVICE_ASSET}
        {...CARD_PROPS}
        availableToBook={false}
      />
    );

    expect(
      screen.getByText(
        'Comes back not bookable: "Available for bookings" is off.'
      )
    ).toBeInTheDocument();
  });

  it("says an asset whose bookings switch is on comes back bookable", () => {
    caller.roles = [OrganizationRoles.BASE];

    render(<OutOfServiceCard asset={OUT_OF_SERVICE_ASSET} {...CARD_PROPS} />);

    expect(
      screen.getByText("Comes back available for bookings.")
    ).toBeInTheDocument();
  });

  it("says a kit member comes back bookable through its kit", () => {
    caller.roles = [OrganizationRoles.BASE];

    render(
      <OutOfServiceCard
        asset={OUT_OF_SERVICE_ASSET}
        {...CARD_PROPS}
        isKitMember
      />
    );

    expect(
      screen.getByText("Comes back available for bookings as part of its kit.")
    ).toBeInTheDocument();
  });

  it('offers a Manager "Put back in service" with "Managers can edit assets" off', () => {
    caller.roles = withWorkspaceGrants([OrganizationRoles.MANAGER], {
      managersCanEditAssets: false,
    });

    render(<OutOfServiceCard asset={OUT_OF_SERVICE_ASSET} {...CARD_PROPS} />);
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
      <OutOfServiceCard asset={OUT_OF_SERVICE_ASSET} {...CARD_PROPS} />
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Put back in service" })
    );
    expect(
      screen.getByRole("dialog", { name: "Put back in service dialog" })
    ).toBeInTheDocument();

    // The put-back lands: the page reloads the asset in service, the card
    // goes, and a later take-out brings it back.
    rerender(<OutOfServiceCard asset={inService} {...CARD_PROPS} />);
    rerender(
      <OutOfServiceCard
        {...CARD_PROPS}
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

  it("lets a long unbroken reason wrap inside the card", () => {
    caller.roles = [OrganizationRoles.BASE];
    const reason =
      "Sent for repair https://support.example.com/tickets/RMA20261203000123456789/details";

    render(
      <OutOfServiceCard
        {...CARD_PROPS}
        asset={{ ...OUT_OF_SERVICE_ASSET, outOfServiceReason: reason }}
      />
    );

    // why: jsdom lays nothing out, so this pins the class that breaks the
    // reason's longest word; the wrapping itself shows only in a browser
    expect(screen.getByText(reason)).toHaveClass("break-words");
  });

  it("offers no Show more for a reason that fits in three lines", () => {
    caller.roles = [OrganizationRoles.BASE];

    render(<OutOfServiceCard asset={OUT_OF_SERVICE_ASSET} {...CARD_PROPS} />);

    expect(screen.getByText("Lens cracked")).toHaveClass("line-clamp-3");
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("folds a reason longer than three lines and unfolds it on Show more", () => {
    caller.roles = [OrganizationRoles.BASE];
    reasonRunsPastThreeLines();

    render(<OutOfServiceCard asset={OUT_OF_SERVICE_ASSET} {...CARD_PROPS} />);
    const reason = screen.getByText("Lens cracked");
    const showMore = screen.getByRole("button", { name: "Show more" });
    expect(showMore).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(showMore);

    expect(reason).not.toHaveClass("line-clamp-3");
    const showLess = screen.getByRole("button", { name: "Show less" });
    expect(showLess).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(showLess);

    expect(reason).toHaveClass("line-clamp-3");
  });

  it("says since when instead of by whom once that member is gone", () => {
    caller.roles = [OrganizationRoles.ADMIN];

    render(
      <OutOfServiceCard
        {...CARD_PROPS}
        asset={{ ...OUT_OF_SERVICE_ASSET, outOfServiceBy: null }}
      />
    );

    const card = screen.getByRole("region", { name: "Out of service" });
    expect(card).toHaveTextContent("Since 2026-12-01T09:30:00.000Z");
    expect(card).not.toHaveTextContent("By");
  });

  it("draws nothing for an asset in service or an archived one", () => {
    caller.roles = [OrganizationRoles.ADMIN];

    const { container, rerender } = render(
      <OutOfServiceCard
        {...CARD_PROPS}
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
        {...CARD_PROPS}
        asset={{ ...OUT_OF_SERVICE_ASSET, archivedAt: "2026-12-02" }}
      />
    );
    expect(container).toBeEmptyDOMElement();
  });
});
