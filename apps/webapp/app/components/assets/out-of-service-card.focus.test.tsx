/**
 * Where keyboard focus lands when the out-of-service card's put-back dialog
 * closes, with the real Radix alert dialog and a route whose loader reloads
 * the asset after the put-back.
 *
 * A put-back that lands removes the card, its button included, so focus goes
 * to the target the page hands the card. Cancel leaves the card on screen,
 * so focus goes back to the button that opened the dialog.
 *
 * @see {@link file://./out-of-service-card.tsx}
 */
import { useRef } from "react";
import { OrganizationRoles } from "@prisma/client";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRoutesStub, useLoaderData } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OutOfServiceCard } from "./out-of-service-card";

// why: the real hook reads the `_layout` route loader, which is not mounted;
// an admin holds `asset: out-of-service`
vi.mock("~/hooks/use-organization-roles", () => ({
  useOrganizationRoles: () => [OrganizationRoles.ADMIN],
}));

// why: the details read the viewer's time zone from the root loader, which is
// not mounted
vi.mock("~/hooks/use-format-prefs", () => ({
  useFormatPrefs: () => ({ timeZone: "UTC" }),
}));

// why: `DateS` reads the user's format preferences from the root loader;
// printing its input is enough here
vi.mock("~/components/shared/date", () => ({
  DateS: ({ date }: { date: Date | string }) => (
    <span>{date instanceof Date ? date.toISOString() : date}</span>
  ),
}));

/** Whether the asset is out of service, as the loader reads it. */
let outOfService = true;

/** The asset as the asset page's loader hands it to the card. */
function loadAsset() {
  return {
    id: "asset-1",
    title: "ZZ Camera",
    archivedAt: null,
    outOfServiceAt: outOfService ? "2026-12-01T09:30:00.000Z" : null,
    outOfServiceReason: outOfService ? "Lens cracked" : null,
    outOfServiceUntil: null,
    outOfServiceBy: outOfService
      ? { displayName: "Sam Rivers", firstName: "Samuel" }
      : null,
  };
}

/** The page: a focusable heading, then the card. */
function AssetPage() {
  const asset = useLoaderData<typeof loadAsset>();
  const headingRef = useRef<HTMLHeadingElement>(null);
  return (
    <>
      <h2 ref={headingRef} tabIndex={-1}>
        ZZ Camera
      </h2>
      <OutOfServiceCard
        asset={asset}
        focusAfterPutBack={() => headingRef.current}
      />
    </>
  );
}

/** Renders the page; its action puts the asset back in service. */
function renderPage() {
  const Stub = createRoutesStub([
    {
      path: "/assets/:assetId",
      Component: AssetPage,
      loader: loadAsset,
      action: () => {
        outOfService = false;
        return { error: null, success: true };
      },
    },
  ]);
  render(<Stub initialEntries={["/assets/asset-1"]} />);
}

/** Opens the put-back dialog from the card's button and returns the button. */
async function openFromCard(user: ReturnType<typeof userEvent.setup>) {
  const button = await screen.findByRole("button", {
    name: "Put back in service",
  });
  await user.click(button);
  await screen.findByRole("alertdialog");
  return button;
}

beforeEach(() => {
  outOfService = true;
});

describe("OutOfServiceCard focus", () => {
  it("moves focus to the page's target once a put-back removes the card", async () => {
    const user = userEvent.setup();
    renderPage();
    await openFromCard(user);

    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Put back in service",
      })
    );

    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Out of service" })).toBe(
        null
      )
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("heading", { name: "ZZ Camera" })
      )
    );
  });

  it("returns focus to the card's button on Cancel", async () => {
    const user = userEvent.setup();
    renderPage();
    const button = await openFromCard(user);

    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Cancel",
      })
    );

    await waitFor(() => expect(document.activeElement).toBe(button));
    expect(
      screen.getByRole("region", { name: "Out of service" })
    ).toBeInTheDocument();
  });
});
