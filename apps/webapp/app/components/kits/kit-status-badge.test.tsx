/**
 * KitStatusBadge: the kit's status, "Out of service" for an available kit
 * with an out-of-service member, the red chip beside a held kit's status, and
 * the "Not bookable" chip both replace.
 *
 * @see {@link file://./kit-status-badge.tsx}
 */
import type { ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { KitStatusBadge } from "./kit-status-badge";

// why: Radix tooltips mount their content only on hover through a portal;
// rendering it inline lets the test read the names the tooltip carries
vi.mock("../shared/tooltip", () => ({
  TooltipProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: ReactNode }) => (
    <div data-testid="tooltip">{children}</div>
  ),
}));

describe("KitStatusBadge", () => {
  it("shows the status alone for a bookable kit with no out-of-service member", () => {
    render(
      <KitStatusBadge
        status="AVAILABLE"
        availableToBook
        outOfServiceMembers={[]}
      />
    );

    expect(screen.getByText("Available")).toBeInTheDocument();
    expect(
      screen.queryByText("Has out-of-service asset")
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Not bookable")).not.toBeInTheDocument();
  });

  it("shows Not bookable for a kit with an unbookable member", () => {
    render(
      <KitStatusBadge
        status="AVAILABLE"
        availableToBook={false}
        outOfServiceMembers={[]}
      />
    );

    expect(screen.getByText("Not bookable")).toBeInTheDocument();
  });

  it("names the out-of-service members and leaves Not bookable out", () => {
    render(
      <KitStatusBadge
        status="IN_CUSTODY"
        availableToBook={false}
        outOfServiceMembers={[
          { id: "a-1", title: "Lens" },
          { id: "a-2", title: "Tripod" },
        ]}
      />
    );

    expect(screen.getByText("In custody")).toBeInTheDocument();
    expect(screen.getByText("Has out-of-service asset")).toBeInTheDocument();
    expect(screen.getByTestId("tooltip")).toHaveTextContent(
      "Out of service: Lens, Tripod"
    );
    expect(screen.queryByText("Not bookable")).not.toBeInTheDocument();
  });

  it("reads Out of service, not Available, for an available kit with an out-of-service member", () => {
    render(
      <KitStatusBadge
        status="AVAILABLE"
        availableToBook={false}
        outOfServiceMembers={[{ id: "a-1", title: "ZZ Lens" }]}
      />
    );

    expect(screen.getByText("Out of service")).toBeInTheDocument();
    expect(screen.queryByText("Available")).not.toBeInTheDocument();
    expect(
      screen.queryByText("Has out-of-service asset")
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Not bookable")).not.toBeInTheDocument();
    expect(screen.getByTestId("tooltip")).toHaveTextContent(
      "Out of service: ZZ Lens"
    );
  });

  it("keeps Checked out and adds the chip for a checked-out kit", () => {
    render(
      <KitStatusBadge
        status="CHECKED_OUT"
        availableToBook
        outOfServiceMembers={[{ id: "a-1", title: "ZZ Lens" }]}
      />
    );

    expect(screen.getByText("Checked out")).toBeInTheDocument();
    expect(screen.getByText("Has out-of-service asset")).toBeInTheDocument();
    expect(screen.queryByText("Out of service")).not.toBeInTheDocument();
  });

  it("lets the keyboard reach the red badge whose tooltip names the members", async () => {
    const user = userEvent.setup();
    const { unmount } = render(
      <KitStatusBadge
        status="AVAILABLE"
        availableToBook
        outOfServiceMembers={[{ id: "a-1", title: "Lens" }]}
      />
    );

    // Focus is what opens the tooltip for a keyboard user.
    await user.tab();
    expect(document.activeElement).toHaveTextContent(/^Out of service$/);
    unmount();

    render(
      <KitStatusBadge
        status="AVAILABLE"
        availableToBook
        outOfServiceMembers={[]}
      />
    );
    await user.tab();
    expect(document.activeElement).toBe(document.body);
  });

  it("names five members, then says how many more", () => {
    render(
      <KitStatusBadge
        status="AVAILABLE"
        availableToBook
        outOfServiceMembers={["A", "B", "C", "D", "E", "F", "G"].map(
          (title) => ({ id: title, title })
        )}
      />
    );

    expect(screen.getByTestId("tooltip")).toHaveTextContent(
      "Out of service: A, B, C, D, E and 2 more"
    );
  });

  it("throws when a caller's query did not load the members", () => {
    // why: React logs the error a render throws; the throw is the assertion
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(() =>
      render(
        <KitStatusBadge
          status="AVAILABLE"
          availableToBook
          outOfServiceMembers={
            undefined as unknown as { id: string; title: string }[]
          }
        />
      )
    ).toThrow("KitStatusBadge got no outOfServiceMembers");
  });
});
