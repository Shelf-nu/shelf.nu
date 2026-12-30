/**
 * FreePlanQuestion - unit tests
 *
 * Covers the moment the card appears, where it stays away, and answering,
 * typing, closing and failing.
 *
 * @see {@link file://./free-plan-question.tsx}
 */
import { useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { createRoutesStub, Link, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "~/components/shared/modal";
import type { FreePlanQuestionPayload } from "~/modules/free-plan-question/service.server";
import {
  ASK_WITHOUT_ASSET_AFTER_MS,
  FreePlanQuestion,
  REPORT_TIMEOUT_MS,
  SETTLE_MS,
} from "./free-plan-question";

const QUESTION = "What made you start on the free plan?";
const WAIT_MS = ASK_WITHOUT_ASSET_AFTER_MS;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Someone who hasn't added an asset. */
const NO_ASSET = { userId: "user-1", hasAsset: false, expiresInMs: DAY_MS };

/** Reports the endpoint received, in order. */
let reports: Record<string, FormDataEntryValue>[] = [];
/** What the endpoint answers. */
let reply: () => unknown = () => ({ error: null, success: true });

/** Stands in for the endpoint: records the report, then replies. */
const endpoint = vi.fn(async (_url: string, init: RequestInit) => {
  reports.push(Object.fromEntries(init.body as FormData));
  return Response.json(await reply());
});

/** Renders the card in a router whose endpoint records the reports. */
function renderCard({
  question = { userId: "user-1", hasAsset: true, expiresInMs: DAY_MS },
  cornerTaken = false,
  path = "/assets",
}: {
  question?: FreePlanQuestionPayload | null;
  cornerTaken?: boolean;
  path?: string;
} = {}) {
  const Stub = createRoutesStub([
    {
      path: "*",
      Component: () => (
        <>
          <Link to="/assets/new">New asset</Link>
          <Link to="/assets">Assets</Link>
          <Link to="/assets?per_page=20">Show 20</Link>
          <FreePlanQuestion
            // The loader stops offering the question once it is answered.
            question={useLocation().search ? null : question}
            cornerTaken={cornerTaken}
          />
        </>
      ),
    },
  ]);
  return render(<Stub initialEntries={[path]} />);
}

/** Lets time pass, including the promises that resolve meanwhile. */
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

/** Presses a button and lets the report land. */
async function press(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
  await pass(50);
}

/** Sizes the window. */
function resize(width: number, height: number) {
  window.innerWidth = width;
  window.innerHeight = height;
}

beforeEach(() => {
  vi.useFakeTimers();
  reports = [];
  reply = () => ({ error: null, success: true });
  resize(1440, 900);
  // why: the card posts over the network
  vi.stubGlobal("fetch", endpoint);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("FreePlanQuestion", () => {
  it("appears a few seconds after the first asset and reports it once", async () => {
    renderCard();
    await pass(SETTLE_MS - 100);
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();

    await pass(200);
    expect(screen.getByText(QUESTION)).toBeInTheDocument();
    expect(reports).toEqual([{ intent: "shown", afterFirstAsset: "true" }]);
  });

  it("waits longer without an asset", async () => {
    renderCard({
      question: NO_ASSET,
    });
    // The first look comes after a second.
    await pass(WAIT_MS + 900);
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();

    await pass(200);
    expect(screen.getByText(QUESTION)).toBeInTheDocument();
    expect(reports).toEqual([{ intent: "shown", afterFirstAsset: "false" }]);
  });

  it.each([
    ["someone who is not asked", { question: null }],
    ["a form page", { path: "/assets/new" }],
    ["a taken corner", { cornerTaken: true }],
  ])("stays away for %s", async (_case, props) => {
    renderCard(props);
    await pass(WAIT_MS * 2);
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
    expect(reports).toEqual([]);
  });

  it("steps aside on a form page and returns on a list page", async () => {
    renderCard();
    await pass(SETTLE_MS + 50);

    fireEvent.click(screen.getByText("New asset"));
    await pass(50);
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("Assets"));
    await pass(50);
    expect(screen.getByText(QUESTION)).toBeInTheDocument();
    expect(reports).toHaveLength(1);
  });

  it.each([
    ["phone", 390, 844],
    ["low window", 1366, 650],
  ])("starts as one button on a %s", async (_case, width, height) => {
    resize(width, height);
    renderCard();
    await pass(SETTLE_MS + 50);
    expect(
      screen.queryByRole("button", { name: "Something else" })
    ).not.toBeInTheDocument();

    await press("Pick an answer");
    expect(
      screen.getByRole("button", { name: "Something else" })
    ).toBeInTheDocument();
  });

  it("saves a tapped answer, thanks, and is gone after leaving the page", async () => {
    renderCard();
    await pass(SETTLE_MS + 50);
    await press("The Team plan costs too much");

    expect(reports[1]).toEqual({
      intent: "answer",
      afterFirstAsset: "true",
      reason: "too_expensive",
    });
    expect(screen.getByRole("status")).toHaveTextContent("Thanks, that helps");
    // No chat is configured here, so no help is offered.
    expect(
      screen.queryByRole("button", { name: "Want help setting this up?" })
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("New asset"));
    await pass(50);
    fireEvent.click(screen.getByText("Assets"));
    await pass(WAIT_MS);
    expect(screen.queryByText("Thanks, that helps")).not.toBeInTheDocument();
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
  });

  it.each(["saving", "saved"])(
    "still thanks when the list reloads with the answer %s",
    async (status) => {
      renderCard();
      await pass(SETTLE_MS + 50);
      let save: (value: unknown) => void = () => {};
      reply = () => new Promise((resolve) => (save = resolve));
      await press("The Team plan costs too much");
      const finish = async () => {
        save({ error: null, success: true });
        await pass(50);
      };

      if (status === "saved") await finish();
      fireEvent.click(screen.getByText("Show 20"));
      await pass(50);
      if (status === "saving") await finish();

      expect(screen.getByText("Thanks, that helps")).toBeInTheDocument();
    }
  );

  it("sends typed text with 'Something else'", async () => {
    renderCard();
    await pass(SETTLE_MS + 50);
    await press("Something else");
    fireEvent.change(screen.getByLabelText(/Tell us in a few words/), {
      target: { value: "Testing for a friend" },
    });
    await press("Send");

    expect(reports[1]).toMatchObject({
      reason: "other",
      detail: "Testing for a friend",
    });
    expect(screen.getByText("Thanks, that helps")).toBeInTheDocument();
  });

  it("closes for good without an answer", async () => {
    renderCard();
    await pass(SETTLE_MS + 50);
    await press("Close question");
    await pass(WAIT_MS);

    expect(reports[1]).toMatchObject({ intent: "close" });
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
  });

  it("keeps the answers and says so when saving fails", async () => {
    renderCard();
    await pass(SETTLE_MS + 50);
    reply = () => ({ error: { message: "We couldn't save your answer." } });
    await press("The free plan does what we need");

    expect(screen.getByRole("alert")).toHaveTextContent("couldn't save");
    expect(
      screen.getByRole("button", { name: "The free plan does what we need" })
    ).toBeEnabled();
  });

  it("leaves the page alone when the connection drops, and lets them retry", async () => {
    const offline = () => {
      throw new TypeError("Failed to fetch");
    };
    reply = offline;
    renderCard();
    await pass(SETTLE_MS + 50);
    // Reported twice, then left alone.
    expect(reports).toHaveLength(2);
    await press("The free plan does what we need");
    expect(screen.getByRole("alert")).toHaveTextContent("try again");

    reply = () => ({ error: null, success: true });
    await press("The free plan does what we need");
    expect(screen.getByText("Thanks, that helps")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("doesn't ask again when they leave before the answer is saved", async () => {
    renderCard();
    await pass(SETTLE_MS + 50);
    let save: (value: unknown) => void = () => {};
    reply = () => new Promise((resolve) => (save = resolve));
    await press("The free plan does what we need");
    fireEvent.click(screen.getByText("New asset"));
    await pass(50);
    save({ error: null, success: true });
    await pass(50);

    fireEvent.click(screen.getByText("Assets"));
    await pass(WAIT_MS);
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
  });

  it("tries a close that failed once more", async () => {
    renderCard();
    await pass(SETTLE_MS + 50);
    reply = () => ({ error: { message: "No" } });
    await press("Close question");

    expect(reports.map(({ intent }) => intent)).toEqual([
      "shown",
      "close",
      "close",
    ]);
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
  });

  it("can't be closed while an answer is being saved", async () => {
    renderCard();
    await pass(SETTLE_MS + 50);
    reply = () => new Promise(() => {});
    await press("The free plan does what we need");

    expect(
      screen.getByRole("button", { name: "Close question" })
    ).toBeDisabled();
  });

  it("waits for the person when its moment comes in a background tab", async () => {
    let visibility = "hidden";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(
      () => visibility as DocumentVisibilityState
    );
    renderCard();
    await pass(WAIT_MS);
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
    expect(reports).toEqual([]);

    visibility = "visible";
    await pass(SETTLE_MS + 1000);
    expect(screen.getByText(QUESTION)).toBeInTheDocument();
    expect(reports).toHaveLength(1);
  });

  it("doesn't count the time behind a dialog that mounts after the card", async () => {
    const dialog = (open: boolean) => (
      <AlertDialog open={open}>
        <AlertDialogContent>
          <AlertDialogTitle>Turn on two-factor</AlertDialogTitle>
          <AlertDialogDescription>Asks something else</AlertDialogDescription>
        </AlertDialogContent>
      </AlertDialog>
    );
    const Stub = createRoutesStub([
      {
        path: "*",
        Component: () => {
          const [open, setOpen] = useState(true);
          return (
            <>
              <FreePlanQuestion question={NO_ASSET} cornerTaken={false} />
              {dialog(open)}
              <button
                type="button"
                onClick={() => setOpen(false)}
                data-testid="not-now"
              />
            </>
          );
        },
      },
    ]);
    render(<Stub initialEntries={["/assets"]} />);
    await pass(WAIT_MS + 60_000);
    fireEvent.click(screen.getByTestId("not-now"));

    await pass(WAIT_MS - 1000);
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
    await pass(3000);
    expect(screen.getByText(QUESTION)).toBeInTheDocument();
  });

  it("leaves the focus alone when it comes back with the text field", async () => {
    renderCard();
    await pass(SETTLE_MS + 50);
    await press("Something else");
    fireEvent.click(screen.getByText("New asset"));
    await pass(50);
    fireEvent.click(screen.getByText("Assets"));
    await pass(50);

    expect(screen.getByLabelText(/Tell us in a few words/)).not.toHaveFocus();

    await press("Back");
    expect(
      screen.getByRole("button", { name: "Something else" })
    ).toHaveFocus();
  });

  it("waits until a dialog on top of the page is gone", async () => {
    const Dialog = ({ open }: { open: boolean }) => (
      <AlertDialog open={open}>
        <AlertDialogContent>
          <AlertDialogTitle>Turn on two-factor</AlertDialogTitle>
          <AlertDialogDescription>Asks something else</AlertDialogDescription>
        </AlertDialogContent>
      </AlertDialog>
    );
    const { rerender } = render(<Dialog open />);
    renderCard({ question: NO_ASSET });
    await pass(WAIT_MS * 2);
    expect(reports).toEqual([]);

    // The three minutes start once they can look around.
    rerender(<Dialog open={false} />);
    await pass(WAIT_MS - 1000);
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
    await pass(2000);
    expect(screen.getByText(QUESTION)).toBeInTheDocument();
    expect(reports).toHaveLength(1);
  });

  it("goes on with the wait after a reload, per person", async () => {
    const { unmount } = renderCard({ question: NO_ASSET });
    await pass(WAIT_MS - 1000);
    unmount();

    const other = renderCard({ question: { ...NO_ASSET, userId: "user-2" } });
    await pass(SETTLE_MS + 1000);
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
    other.unmount();

    renderCard({ question: NO_ASSET });
    await pass(SETTLE_MS + 50);
    expect(screen.getByText(QUESTION)).toBeInTheDocument();
  });

  it("stays away when they come back to the tab too late", async () => {
    let visibility = "hidden";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(
      () => visibility as DocumentVisibilityState
    );
    renderCard();
    await pass(SETTLE_MS + 50);
    vi.setSystemTime(Date.now() + 2 * DAY_MS);

    visibility = "visible";
    await pass(SETTLE_MS * 2);
    expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();
    expect(reports).toEqual([]);
  });

  it("frees the card when saving takes too long", async () => {
    renderCard();
    await pass(SETTLE_MS + 50);
    endpoint.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError"))
          );
        })
    );
    await press("The free plan does what we need");
    expect(
      screen.getByRole("button", { name: "Close question" })
    ).toBeDisabled();

    await pass(REPORT_TIMEOUT_MS);
    expect(
      screen.getByRole("button", { name: "Close question" })
    ).toBeEnabled();
    expect(screen.getByRole("alert")).toHaveTextContent("try again");
  });

  it("keeps keyboard focus in the card at every step", async () => {
    resize(390, 844);
    renderCard();
    await pass(SETTLE_MS + 50);
    // Appearing must not take focus from what the person is doing.
    expect(document.body).toHaveFocus();

    await press("Pick an answer");
    expect(screen.getAllByRole("button")[1]).toHaveFocus();

    await press("Something else");
    expect(screen.getByLabelText(/Tell us in a few words/)).toHaveFocus();

    await press("Back");
    expect(
      screen.getByRole("button", { name: "Something else" })
    ).toHaveFocus();

    reply = () => ({ error: { message: "No" } });
    await press("The Team plan costs too much");
    // The failure renders first, focus follows a frame later.
    await pass(50);
    expect(
      screen.getByRole("button", { name: "The Team plan costs too much" })
    ).toHaveFocus();
  });

  it("clears the error while they type, and keeps the text after 'Back'", async () => {
    renderCard();
    await pass(SETTLE_MS + 50);
    await press("Something else");
    const message = "Please type your answer";
    reply = () => ({
      error: {
        message,
        additionalData: { validationErrors: { detail: { message } } },
      },
    });
    const field = () => screen.getByLabelText(/Tell us in a few words/);
    fireEvent.change(field(), { target: { value: "  " } });
    await press("Send");
    expect(screen.getByText(message)).toBeInTheDocument();

    fireEvent.change(field(), { target: { value: "Only for a club" } });
    expect(screen.queryByText(message)).not.toBeInTheDocument();
    expect(screen.getByText("15 / 300")).toBeInTheDocument();

    await press("Back");
    await press("Something else");
    expect(field()).toHaveValue("Only for a club");
  });

  it("drops an old error when they choose to type instead", async () => {
    renderCard();
    await pass(SETTLE_MS + 50);
    reply = () => ({ error: { message: "No" } });
    await press("The Team plan costs too much");
    expect(screen.getByRole("alert")).toBeInTheDocument();

    await press("Something else");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
