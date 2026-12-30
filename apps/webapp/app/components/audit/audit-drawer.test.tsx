/**
 * The audit scanner drawer's Complete Audit dialog: which result it shows.
 *
 * The dialog shows the audit's saved result (`savedResult`, from the audit
 * layout's loader), which holds every auditor's scans, not the drawer's own
 * list. The loader does not re-run after a scan saved on the scanner, so the
 * drawer reads it again when the dialog opens, and shows no figures until
 * that read is back.
 *
 * @see {@link file://./audit-drawer.tsx}
 * @see {@link file://./../scanner/drawer/uses/add-assets-to-booking-drawer.test.tsx},
 *   whose mounting pattern this follows (a Jotai `Provider` with a seeded
 *   store, the router hooks stubbed).
 */
import type { ComponentProps } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { Provider } from "jotai";
import { createStore } from "jotai/vanilla";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { auditSessionAtom } from "~/atoms/qr-scanner";
import { SHARED_AUDIT_COMPLETION_MESSAGE } from "~/modules/audit/completion-policy";
import { summarizeAudit } from "~/modules/audit/quantity";

import { RESULT_UPDATING_REASON } from "./audit-count-flow";
import AuditDrawer from "./audit-drawer";

// why: the drawer's removal fetcher, the saved result's revalidation and the
// dialog's form need a mounted data router; `revalidate` is a network round
// trip each case settles by hand.
const mockRevalidate = vi.fn<() => Promise<void>>();
vi.mock("react-router", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-router");
  return {
    ...actual,
    useFetcher: () => ({ state: "idle", data: undefined, submit: vi.fn() }),
    useRevalidator: () => ({ revalidate: mockRevalidate, state: "idle" }),
    useNavigation: () => ({ state: "idle" }),
    useActionData: () => undefined,
    useLoaderData: () => ({}),
    useRouteLoaderData: () => undefined,
    useLocation: () => ({
      pathname: "/audits/audit-1/scan",
      search: "",
      hash: "",
      state: null,
      key: "test",
    }),
    useSearchParams: () => [new URLSearchParams(), vi.fn()],
    useFetchers: () => [],
    Link: ({ to, children, ...rest }: any) => (
      <a href={typeof to === "string" ? to : undefined} {...rest}>
        {children}
      </a>
    ),
    Form: ({ children, ...props }: ComponentProps<"form">) => (
      <form {...props}>{children}</form>
    ),
  };
});

// why: the drawer reads the sidebar's state to sit beside it, and the real hook
// throws without the app shell's provider.
vi.mock("~/components/layout/sidebar/sidebar", () => ({
  useSidebar: () => ({ state: "expanded" }),
}));

// why: the scanner-mode hook reads the DOM for the live code scanner, which
// this test does not render.
vi.mock("~/components/scanner/code-scanner", () => ({
  useGlobalModeViaObserver: () => "scanner",
}));

// why: the photo picker uploads through fetchers and object URLs, neither of
// which this test exercises.
vi.mock("~/components/audit/audit-image-upload-box", () => ({
  AuditImageUploadSection: () => null,
}));

/** What the audit holds: both expected assets found, by any auditor. */
const SAVED = summarizeAudit({
  isAuditCompleted: false,
  lines: { expected: 2, found: 2, missing: 0, unexpected: 0 },
  rows: [],
});

type DrawerProps = Partial<ComponentProps<typeof AuditDrawer>>;

/**
 * Mounts the drawer of an open audit expecting two assets, none on its list.
 * Returns a function that renders it again with other props.
 */
function renderDrawer(props: DrawerProps = {}) {
  const store = createStore();
  store.set(auditSessionAtom, {
    id: "audit-1",
    name: "ZZ Test Audit",
    expectedAssetCount: 2,
    foundAssetCount: 2,
    missingAssetCount: 0,
    unexpectedAssetCount: 0,
  });
  const drawer = (current: DrawerProps) => (
    <Provider store={store}>
      <AuditDrawer
        contextLabel="Location"
        contextName="ZZ Test Room"
        expectedAssets={[
          { id: "a1", name: "ZZ Laptop", type: "asset", auditStatus: "found" },
          { id: "a2", name: "ZZ Camera", type: "asset", auditStatus: "found" },
        ]}
        savedResult={SAVED}
        canComplete
        isShared={false}
        defaultExpanded
        {...current}
      />
    </Provider>
  );
  const { rerender } = render(drawer(props));
  return (next: DrawerProps) => rerender(drawer(next));
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("AuditDrawer, the Complete Audit dialog", () => {
  it("shows no figures until the saved result is read again, then shows the saved result", async () => {
    let settle: () => void = () => {};
    mockRevalidate.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          settle = resolve;
        })
    );
    renderDrawer();

    fireEvent.click(screen.getByRole("button", { name: "Complete Audit" }));
    const dialog = screen.getByRole("alertdialog");

    expect(mockRevalidate).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status")).toHaveTextContent(
      RESULT_UPDATING_REASON
    );
    expect(dialog).not.toHaveTextContent("No assets were scanned");

    await act(async () => {
      settle();
      await Promise.resolve();
    });

    // The saved result: both assets found, though this drawer scanned none.
    expect(dialog).toHaveTextContent("Audit Summary");
    expect(dialog).toHaveTextContent("Found:2");
    expect(dialog).not.toHaveTextContent("No assets were scanned");
  });

  it("names the assignees without a recorded scan", async () => {
    mockRevalidate.mockResolvedValueOnce(undefined);
    renderDrawer({ isShared: true, assigneesWithoutScans: ["ZZ Ann"] });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Complete Audit" }));
      await Promise.resolve();
    });

    expect(screen.getByRole("alertdialog")).toHaveTextContent(
      "No scans recorded for ZZ Ann."
    );
  });

  it("says who completes the audit in place of the button for a member who shares it", () => {
    renderDrawer({ canComplete: false });

    expect(screen.getByText(SHARED_AUDIT_COMPLETION_MESSAGE)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Complete Audit" })).toBeNull();
    // The way out of the scanner stays.
    expect(screen.getByRole("link", { name: "Close" })).toBeVisible();
  });

  it("stops reading the result once the caller may no longer complete", async () => {
    mockRevalidate.mockResolvedValue();
    const update = renderDrawer();
    fireEvent.click(screen.getByRole("button", { name: "Complete Audit" }));
    await act(async () => {});
    expect(mockRevalidate).toHaveBeenCalledTimes(1);

    // A second assignee takes the dialog away while it is open. Scans saved
    // after that have no dialog to refresh.
    update({ canComplete: false, pendingScanCount: 1 });
    update({ canComplete: false, pendingScanCount: 0 });

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(mockRevalidate).toHaveBeenCalledTimes(1);
  });
});
