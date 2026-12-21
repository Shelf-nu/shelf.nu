/**
 * The booking header's Reserve and Check out controls while the booking still
 * has an out-of-service asset to send out.
 *
 * The server refuses both (and "Check out remaining") with a sentence naming
 * the assets; these pin that the buttons are off before the click and say the
 * same sentence, kit members named under their kit, ahead of the
 * "unavailable" reason. The form is mounted with its fields, header portal and
 * sibling menus stubbed: what is under test is the two reason chains, not the
 * inputs.
 *
 * @see {@link file://./edit-booking-form.tsx}
 * @see {@link file://../../../modules/booking/unavailable-assets.ts} outOfServiceBookingReason
 */
import type { ReactNode } from "react";
import { forwardRef } from "react";
import { BookingStatus } from "@prisma/client";
import { HARDCODED_DEFAULT_PREFS } from "@shelf/datetime";
import { BOOKING_RESERVE_BLOCKED_LABELS } from "@shelf/labels";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UnavailableAssetRow } from "~/modules/booking/unavailable-assets";
import {
  NO_WORKSPACE_GRANTS,
  resolveRoleAccess,
} from "~/utils/permissions/role-access";
import { EditBookingForm } from "./edit-booking-form";

const mockLoaderData = vi.fn();
const mockCanPutBack = vi.fn(() => true);
/** The viewer's roles, and the workspace's explicit check-out rule for admins. */
const viewer = vi.hoisted(() => ({
  roles: ["OWNER"] as ("OWNER" | "ADMIN")[],
  explicitCheckoutForAdmins: false,
}));

// why: the form reads the booking page's loader data, the action result and
// the navigation state, and no data router is mounted around it here.
vi.mock("react-router", async () => {
  const actual = (await vi.importActual("react-router")) as Record<
    string,
    unknown
  >;
  return {
    ...actual,
    useLoaderData: () => mockLoaderData(),
    useActionData: () => undefined,
    useNavigation: () => ({ state: "idle" }),
  };
});

// why: the custom Form wraps the router's data-router Form; a plain form is
// enough to hold the buttons this suite reads.
vi.mock("../../custom-form", () => ({
  Form: forwardRef<HTMLFormElement, { children: ReactNode }>(function TestForm(
    { children },
    ref
  ) {
    return <form ref={ref}>{children}</form>;
  }),
}));

// why: the header actions portal into the page header, which is not mounted.
vi.mock("../../layout/header/absolute-positioned-header-actions", () => ({
  AbsolutePositionedHeaderActions: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
}));

// why: the input fields read layout loader data and pickers this suite does
// not exercise; the reasons under test do not depend on them.
vi.mock("./fields/custodian", () => ({ CustodianField: () => null }));
vi.mock("./fields/dates", () => ({ DatesFields: () => null }));
vi.mock("./fields/description", () => ({ DescriptionField: () => null }));
vi.mock("./fields/name", () => ({ NameField: () => null }));
vi.mock("./fields/tag-field", () => ({ default: () => null }));

// why: sibling header controls with their own suites and their own loader
// reads; only the check-out control's inputs are asserted here.
vi.mock("../actions-dropdown", () => ({ ActionsDropdown: () => null }));
vi.mock("../approval/approve-booking-dialog", () => ({ default: () => null }));
vi.mock("../booking-process-sidebar", () => ({ default: () => null }));
vi.mock("../checkin-dropdown", () => ({ default: () => null }));
vi.mock("../../forms/unsaved-changes-bar", () => ({
  UnsavedChangesGuard: () => null,
}));

/** A disabled reason as `Button` takes it. */
type Disabled = boolean | { reason: ReactNode } | undefined;

// why: the dropdown is a menu with its own suite (checkout-dropdown.test.tsx);
// here it only shows the reasons the form hands it.
vi.mock("../checkout-dropdown", () => ({
  default: ({
    checkOutDisabled,
    checkOutRemainingDisabled,
  }: {
    checkOutDisabled?: Disabled;
    checkOutRemainingDisabled?: Disabled;
  }) => (
    <div>
      <p data-testid="check-out-reason">
        {typeof checkOutDisabled === "object" ? checkOutDisabled.reason : ""}
      </p>
      <p data-testid="check-out-remaining-reason">
        {typeof checkOutRemainingDisabled === "object"
          ? checkOutRemainingDisabled.reason
          : ""}
      </p>
    </div>
  ),
}));

// why: layout loader data (`_layout`) is not mounted; these hooks read it.
vi.mock("~/hooks/use-booking-settings", () => ({
  useBookingSettings: () => ({
    bufferStartTime: 0,
    tagsRequired: false,
    maxBookingLength: null,
    maxBookingLengthSkipClosedDays: false,
    requireApprovalForBase: false,
    requireApprovalForSelfService: false,
    requireExplicitCheckoutForAdmin: viewer.explicitCheckoutForAdmins,
    requireExplicitCheckoutForSelfService: false,
    requireExplicitCheckinForAdmin: false,
    requireExplicitCheckinForSelfService: false,
  }),
}));
vi.mock("~/hooks/use-working-hours", () => ({
  useWorkingHours: () => ({ workingHours: null, isLoading: false }),
}));
vi.mock("~/hooks/use-format-prefs", () => ({
  useFormatPrefs: () => HARDCODED_DEFAULT_PREFS,
}));
vi.mock("~/hooks/use-organization-roles", () => ({
  useOrganizationRoles: () => viewer.roles,
}));
vi.mock("~/hooks/use-role-access", () => ({
  useRoleAccess: () =>
    resolveRoleAccess({
      roles: viewer.roles,
      workspace: {
        selfServiceCanSeeBookings: false,
        baseUserCanSeeBookings: false,
        selfServiceCanSeeCustody: false,
        baseUserCanSeeCustody: false,
        ...NO_WORKSPACE_GRANTS,
      },
    }),
}));
vi.mock("~/hooks/use-reservation-is-request", () => ({
  useReservationIsRequest: () => false,
  useReservationWordedAsRequest: () => false,
}));
vi.mock("~/hooks/use-can-archive-assets", () => ({
  useCanArchiveAssets: () => true,
}));
// why: the way out in the sentence depends on this grant; each case sets it.
vi.mock("~/hooks/use-can-take-assets-out-of-service", () => ({
  useCanTakeAssetsOutOfService: () => mockCanPutBack(),
}));

const DRILL_IN_KIT: UnavailableAssetRow = {
  id: "a1",
  title: "Drill",
  kitName: "Site kit",
};
const TRIPOD: UnavailableAssetRow = {
  id: "a2",
  title: "Tripod",
  kitName: null,
};

/** A model reservation with units still to assign. */
const OUTSTANDING_MODEL_REQUEST = {
  id: "request-1",
  assetModelId: "model-1",
  quantity: 2,
  fulfilledQuantity: 0,
  fulfilledAt: null,
};

/** Flags as `getBookingFlags` returns them for a healthy booking. */
const HEALTHY_FLAGS = {
  hasAssets: true,
  hasModelRequests: false,
  hasUnavailableAssets: false,
  hasArchivedAssets: false,
  hasOutOfServiceAssets: false,
  hasCheckedOutAssets: false,
  hasAlreadyBookedAssets: false,
  hasAssetsInCustody: false,
  hasKitsInCustody: false,
};

/**
 * Mounts the form for a booking in `status` with the given flags and named
 * out-of-service rows. Dates are a week out, so the start never blocks.
 * `hasItemsToCheckOut` defaults to `bookedCount > 0`; pass it to tell the two
 * apart, as a kit counted as one item can. `itemsLeftToCheckOut` is the
 * loader's answer from the bookings list's rule, false by default.
 */
function renderForm({
  status,
  flags = {},
  outOfServiceAssets = [],
  unavailableAssets = [],
  bookedCount = 0,
  hasItemsToCheckOut = bookedCount > 0,
  itemsLeftToCheckOut = false,
  modelRequests = [],
}: {
  status: BookingStatus;
  flags?: Partial<typeof HEALTHY_FLAGS>;
  outOfServiceAssets?: UnavailableAssetRow[];
  unavailableAssets?: UnavailableAssetRow[];
  bookedCount?: number;
  hasItemsToCheckOut?: boolean;
  itemsLeftToCheckOut?: boolean;
  modelRequests?: (typeof OUTSTANDING_MODEL_REQUEST)[];
}) {
  const from = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  const to = new Date(from.getTime() + 24 * 60 * 60 * 1000);
  mockLoaderData.mockReturnValue({
    teamMembers: [],
    teamMembersForForm: [],
    userId: "user-1",
    currentOrganization: { id: "org-1" },
    booking: {
      id: "booking-1",
      from,
      to,
      modelRequests,
      approvedAt: null,
      custodianUserId: "user-1",
      custodianTeamMember: null,
    },
    lifecycleProgress: { bookedCount, hasItemsToCheckOut },
    itemsLeftToCheckOut,
    checkoutSourceQuestions: [],
    requestVersion: 1,
  });

  return render(
    <MemoryRouter>
      <EditBookingForm
        booking={{
          id: "booking-1",
          name: "ZZ Test booking",
          custodianRef: "",
          bookingFlags: { ...HEALTHY_FLAGS, ...flags },
          unavailableAssets,
          archivedAssets: [],
          outOfServiceAssets,
          description: null,
          status,
          tags: [],
        }}
      />
    </MemoryRouter>
  );
}

/** The text of a disabled button's reason, as assistive tech reads it. */
function reasonOf(button: HTMLElement): string | null {
  const id = button.getAttribute("aria-describedby");
  return id ? document.getElementById(id)?.textContent ?? null : null;
}

describe("EditBookingForm: out-of-service assets", () => {
  beforeEach(() => {
    mockCanPutBack.mockReturnValue(true);
    viewer.roles = ["OWNER"];
    viewer.explicitCheckoutForAdmins = false;
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("turns Reserve off and names the assets, kit members under their kit", () => {
    renderForm({
      status: BookingStatus.DRAFT,
      flags: { hasOutOfServiceAssets: true },
      outOfServiceAssets: [DRILL_IN_KIT, TRIPOD],
    });

    const reserve = screen.getByRole("button", { name: "Reserve" });
    expect(reserve).toHaveAttribute("aria-disabled", "true");
    expect(reasonOf(reserve)).toBe(
      '"Tripod" is out of service and cannot be reserved. Remove it from the booking or put it back in service. ' +
        'Kit "Site kit" cannot be reserved because "Drill" is out of service. Remove the kit from the booking or put it back in service.'
    );
  });

  it("gives the out-of-service reason before the unavailable one", () => {
    renderForm({
      status: BookingStatus.DRAFT,
      flags: { hasOutOfServiceAssets: true, hasUnavailableAssets: true },
      outOfServiceAssets: [TRIPOD],
      unavailableAssets: [{ id: "a3", title: "Lamp", kitName: null }],
    });

    expect(reasonOf(screen.getByRole("button", { name: "Reserve" }))).toBe(
      '"Tripod" is out of service and cannot be reserved. Remove it from the booking or put it back in service.'
    );
  });

  it("keeps the unavailable reason when nothing is out of service", () => {
    renderForm({
      status: BookingStatus.DRAFT,
      flags: { hasUnavailableAssets: true },
      unavailableAssets: [{ id: "a3", title: "Lamp", kitName: null }],
    });

    expect(reasonOf(screen.getByRole("button", { name: "Reserve" }))).toContain(
      BOOKING_RESERVE_BLOCKED_LABELS.UNAVAILABLE_ASSETS
    );
  });

  it("leaves Reserve on for a booking with nothing out of service", () => {
    renderForm({ status: BookingStatus.DRAFT });

    expect(screen.getByRole("button", { name: "Reserve" })).not.toHaveAttribute(
      "aria-disabled"
    );
  });

  it("tells a member who cannot put assets back who can", () => {
    mockCanPutBack.mockReturnValue(false);
    renderForm({
      status: BookingStatus.DRAFT,
      flags: { hasOutOfServiceAssets: true },
      outOfServiceAssets: [TRIPOD],
    });

    expect(reasonOf(screen.getByRole("button", { name: "Reserve" }))).toBe(
      '"Tripod" is out of service and cannot be reserved. Remove it from the booking or ask an admin or manager to put it back in service.'
    );
  });

  it("turns the full Check out off on a reservation, with the check-out sentence", () => {
    renderForm({
      status: BookingStatus.RESERVED,
      flags: { hasOutOfServiceAssets: true, hasUnavailableAssets: true },
      outOfServiceAssets: [DRILL_IN_KIT],
    });

    expect(screen.getByTestId("check-out-reason")).toHaveTextContent(
      'Kit "Site kit" cannot be checked out because "Drill" is out of service. Remove the kit from the booking or put it back in service.'
    );
  });

  it("turns Check out remaining off on an ongoing booking, and only while something is out of service", () => {
    renderForm({
      status: BookingStatus.ONGOING,
      flags: { hasOutOfServiceAssets: true },
      outOfServiceAssets: [TRIPOD],
      bookedCount: 2,
    });
    expect(screen.getByTestId("check-out-remaining-reason")).toHaveTextContent(
      '"Tripod" is out of service and cannot be checked out. Remove it from the booking or put it back in service.'
    );
    cleanup();

    renderForm({ status: BookingStatus.ONGOING, bookedCount: 2 });
    expect(
      screen.getByTestId("check-out-remaining-reason")
    ).toBeEmptyDOMElement();
  });

  it("offers check-out on an ongoing booking whose Partial kit still has a member to send, with nothing counted as Booked", () => {
    // Kits counted as one item: the kit reads Partial, so Booked is 0, while
    // one of its members never went out.
    renderForm({
      status: BookingStatus.ONGOING,
      bookedCount: 0,
      hasItemsToCheckOut: true,
    });

    expect(
      screen.getByTestId("check-out-remaining-reason")
    ).toBeInTheDocument();
  });

  it("hides check-out on an ongoing booking with nothing left to send, whatever Booked counts", () => {
    renderForm({
      status: BookingStatus.ONGOING,
      bookedCount: 1,
      hasItemsToCheckOut: false,
    });

    expect(screen.queryByTestId("check-out-remaining-reason")).toBeNull();
  });

  it("offers Check out remaining on an ongoing booking with every asset gone out in part while units are still to go", () => {
    // A pool sent out in part sits in Partial, not Booked: the server rule
    // (the bookings list's) decides whether anything is left to send.
    renderForm({
      status: BookingStatus.ONGOING,
      hasItemsToCheckOut: false,
      itemsLeftToCheckOut: true,
    });
    expect(
      screen.getByTestId("check-out-remaining-reason")
    ).toBeInTheDocument();
    cleanup();

    renderForm({
      status: BookingStatus.ONGOING,
      hasItemsToCheckOut: false,
      itemsLeftToCheckOut: false,
    });
    expect(
      screen.queryByTestId("check-out-remaining-reason")
    ).not.toBeInTheDocument();
  });

  describe("a reservation with model units still to assign, which checks out through the fulfil scanner", () => {
    /** The header's Check Out, which opens the fulfil scanner. */
    function fulfilCheckOut() {
      return screen.getByText("Check Out").closest("a, button")!;
    }

    beforeEach(() => {
      viewer.roles = ["ADMIN"];
    });

    it("leaves Check Out on under the explicit check-out rule, where only scanned items leave", () => {
      viewer.explicitCheckoutForAdmins = true;
      renderForm({
        status: BookingStatus.RESERVED,
        flags: { hasOutOfServiceAssets: true, hasModelRequests: true },
        outOfServiceAssets: [TRIPOD],
        modelRequests: [OUTSTANDING_MODEL_REQUEST],
      });

      expect(fulfilCheckOut()).not.toHaveAttribute("aria-disabled");
    });

    it("keeps Check Out off under the rule for a reason other than out of service", () => {
      viewer.explicitCheckoutForAdmins = true;
      renderForm({
        status: BookingStatus.RESERVED,
        flags: {
          hasOutOfServiceAssets: true,
          hasModelRequests: true,
          hasAssetsInCustody: true,
        },
        outOfServiceAssets: [TRIPOD],
        modelRequests: [OUTSTANDING_MODEL_REQUEST],
      });

      expect(fulfilCheckOut()).toHaveAttribute("aria-disabled", "true");
      expect(reasonOf(fulfilCheckOut() as HTMLElement)).toBe(
        "Some assets in this booking are currently in custody. You need to resolve that before you can check-out"
      );
    });

    it("turns Check Out off without the rule, where the whole booking leaves, with the check-out sentence", () => {
      renderForm({
        status: BookingStatus.RESERVED,
        flags: { hasOutOfServiceAssets: true, hasModelRequests: true },
        outOfServiceAssets: [TRIPOD],
        modelRequests: [OUTSTANDING_MODEL_REQUEST],
      });

      expect(fulfilCheckOut()).toHaveAttribute("aria-disabled", "true");
      expect(reasonOf(fulfilCheckOut() as HTMLElement)).toBe(
        '"Tripod" is out of service and cannot be checked out. Remove it from the booking or put it back in service.'
      );
    });
  });
});
