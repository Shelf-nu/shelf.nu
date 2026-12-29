/**
 * "Skip for now" on the "Protect your account" step counts as "Not now" for
 * the two-factor prompt, so the app does not ask again the moment the person
 * arrives, and still continues to where onboarding was heading.
 *
 * @see {@link file://./../../../app/routes/_welcome+/secure-account.tsx}
 * @see {@link file://./../../../app/components/layout/mfa-setup-prompt.tsx}
 */
import type { ReactNode } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { MFA_SETUP_PROMPT_ACTION } from "~/components/layout/mfa-setup-prompt";
import SecureAccount from "~/routes/_welcome+/secure-account";

const mocks = vi.hoisted(() => ({ submit: vi.fn(), navigate: vi.fn() }));

// why: the page reads its loader data and posts through a fetcher, which need
// a data router; stubs supply `next` and record what the page sends.
vi.mock("react-router", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-router");
  return {
    ...actual,
    useLoaderData: () => ({ next: "/assets" }),
    useFetcher: () => ({
      state: "idle",
      data: undefined,
      submit: mocks.submit,
    }),
    useNavigate: () => mocks.navigate,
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

describe("secure-account: Skip for now", () => {
  it("stores 'Not now' for the two-factor prompt and continues to next", () => {
    render(<SecureAccount />);

    fireEvent.click(screen.getByRole("button", { name: "Skip for now" }));

    expect(mocks.submit).toHaveBeenCalledWith(
      { answer: "snooze" },
      { method: "post", action: MFA_SETUP_PROMPT_ACTION }
    );
    expect(mocks.navigate).toHaveBeenCalledWith("/assets");
  });
});
