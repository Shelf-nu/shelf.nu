/**
 * CornerCards - unit tests: the question waits for the import card, not for
 * the loader to forget the import.
 *
 * @see {@link file://./corner-cards.tsx}
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { createRoutesStub } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AssetImportStatusPayload } from "~/modules/asset-import/types";
import { CornerCards } from "./corner-cards";
import { SETTLE_MS } from "./free-plan-question";

// why: the real hook polls the network; the card only needs the status passed in.
vi.mock("../assets/import-content/import-progress", () => ({
  useAssetImportStatus: (_id: string, initial: AssetImportStatusPayload) =>
    initial,
}));

const QUESTION = "What made you start on the free plan?";

/** Lets time pass, including the promises that resolve meanwhile. */
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  // why: the question reports over the network
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(Response.json({ error: null })))
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

it("asks once the import card is closed, though the import is still reported", async () => {
  const Stub = createRoutesStub([
    {
      path: "*",
      Component: () => (
        <CornerCards
          activeImport={{
            id: "abc",
            status: "RUNNING",
            phase: "ROWS",
            fileName: "assets.csv",
            totalRows: 20,
            processedRows: 10,
            errorMessage: null,
            warningCount: 0,
            completedAt: null,
            isMine: true,
          }}
          question={{ userId: "user-1", hasAsset: true, expiresInMs: 60_000 }}
        />
      ),
    },
  ]);
  render(<Stub initialEntries={["/assets"]} />);
  await pass(SETTLE_MS * 2);
  expect(screen.getByText("Importing assets")).toBeInTheDocument();
  expect(screen.queryByText(QUESTION)).not.toBeInTheDocument();

  fireEvent.click(
    screen.getByRole("button", { name: "Close import progress" })
  );
  await pass(SETTLE_MS + 50);
  expect(screen.getByText(QUESTION)).toBeInTheDocument();
});
