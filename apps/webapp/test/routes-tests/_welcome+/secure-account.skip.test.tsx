/**
 * "Skip for now" on the "Protect your account" step counts as "Not now" for
 * the two-factor prompt. The endpoint saves it and then redirects to where
 * onboarding was heading, so the first page already knows about the skip and
 * the page itself never navigates before the save. A failed save offers a
 * retry and a way to continue.
 *
 * @see {@link file://./../../../app/routes/_welcome+/secure-account.tsx}
 * @see {@link file://./../../../app/routes/api+/user.mfa-setup-prompt.ts}
 */
import type { ReactNode } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { MFA_SETUP_PROMPT_ACTION } from "~/components/layout/mfa-setup-prompt";
import SecureAccount from "~/routes/_welcome+/secure-account";

const mocks = vi.hoisted(() => ({
  fetcher: {
    state: "idle" as "idle" | "submitting",
    data: undefined as unknown,
    submit: vi.fn(),
  },
  navigate: vi.fn(),
}));

// why: the page reads its loader data and posts through a fetcher, which need
// a data router; stubs supply `next` and play the endpoint's answer.
vi.mock("react-router", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-router");
  return {
    ...actual,
    useLoaderData: () => ({ next: "/assets" }),
    useFetcher: () => mocks.fetcher,
    useNavigate: () => mocks.navigate,
    Link: ({ to, children }: { to: string; children: ReactNode }) => (
      <a href={to}>{children}</a>
    ),
  };
});

// why: the enrollment flow talks to the Security tab's action and has its own
// tests; only the way out it is given matters here.
vi.mock("~/components/mfa/enroll-authenticator", () => ({
  EnrollAuthenticator: ({ wayOut }: { wayOut: ReactNode }) => <>{wayOut}</>,
}));

// why: the route module imports server code for its loader, which needs a
// database connection in a unit test.
vi.mock("~/database/db.server", () => ({ db: {} }));

beforeEach(() => {
  mocks.fetcher.state = "idle";
  mocks.fetcher.data = undefined;
  mocks.fetcher.submit.mockReset();
  mocks.navigate.mockReset();
});

describe("secure-account: Skip for now", () => {
  it("posts 'Not now' with a redirect to next, and does not navigate itself", () => {
    render(<SecureAccount />);

    fireEvent.click(screen.getByRole("button", { name: "Skip for now" }));

    expect(mocks.fetcher.submit).toHaveBeenCalledWith(
      { answer: "snooze", redirectTo: "/assets" },
      { method: "post", action: MFA_SETUP_PROMPT_ACTION }
    );
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("offers a retry and a way to continue when the save fails", () => {
    mocks.fetcher.data = { error: { message: "db down" } };

    render(<SecureAccount />);

    expect(screen.getByRole("alert")).toHaveTextContent(
      "We could not save that"
    );
    expect(
      screen.getByRole("link", { name: "continue anyway" })
    ).toHaveAttribute("href", "/assets");
    expect(
      screen.getByRole("button", { name: "Skip for now" })
    ).not.toBeDisabled();
  });

  it("disables the button while saving", () => {
    mocks.fetcher.state = "submitting";

    render(<SecureAccount />);

    expect(screen.getByRole("button", { name: "Skipping..." })).toBeDisabled();
  });
});
