import { StrictMode } from "react";
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  BookingNotes,
  mergeMentionNames,
  optimisticNoteContent,
} from "~/components/booking/notes";
import { buildMentionRoleTag, buildMentionTag } from "~/utils/mention-markdoc";
import { useFetcher, useLoaderData } from "react-router";

// why: supplying deterministic Remix hooks for BookingNotes component rendering
vi.mock("react-router", async () => {
  const actual =
    await vi.importActual<typeof import("react-router")>("react-router");

  return {
    ...actual,
    useLoaderData: vi.fn(),
    useFetcher: vi.fn(() => ({
      Form: ({ children, ...props }: any) => <form {...props}>{children}</form>,
      state: "idle",
      data: null,
      formData: null,
      submit: vi.fn(),
    })),
    Link: ({ to, children, ...props }: any) => (
      <a href={typeof to === "string" ? to : ""} {...props}>
        {children}
      </a>
    ),
  };
});

// why: isolating booking note creation form while testing export button rendering
vi.mock("~/components/booking/notes/new", () => ({
  NewBookingNote: () => <div data-testid="new-booking-note-form" />,
}));

// why: avoid creating a Remix router context for shared date component usage
vi.mock("~/components/shared/date", () => ({
  DateS: ({ date }: { date: string }) => (
    <time data-testid="note-date">{String(date)}</time>
  ),
}));

// why: preventing Remix loader dependency for user data hook usage
vi.mock("~/hooks/use-user-data", () => ({
  useUserData: vi.fn(() => ({
    firstName: "Casey",
    lastName: "Lee",
  })),
}));

// why: the page's URL comes from the router, which is not mounted here; each
// case sets the query string it opens with
let currentSearch = "";
vi.mock("~/hooks/search-params", () => ({
  useSearchParams: () => [new URLSearchParams(currentSearch), vi.fn()],
}));

// why: bypass Remix navigation context requirement inside actions dropdown hooks
vi.mock("~/hooks/use-disabled", () => ({
  useDisabled: vi.fn(() => false),
}));

const useLoaderDataMock = vi.mocked(useLoaderData);
const useFetcherMock = vi.mocked(useFetcher);

describe("BookingNotes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useLoaderDataMock.mockReturnValue({
      booking: {
        id: "booking-42",
        name: "Studio Session",
        notes: [
          {
            id: "booking-note-1",
            content: "Bring lenses",
            type: "COMMENT",
            createdAt: new Date(),
            dateDisplay: "Today",
          },
        ],
      },
      // The activity loader always answers these two, in this shape.
      mentionNames: {},
      mentionMemberIds: [],
    });
  });

  it("keeps its comment form's fetcher to this booking", () => {
    // A comment still sending on another booking must not show here.
    render(<BookingNotes />);

    expect(useFetcherMock).toHaveBeenCalledWith({
      key: "add-note-booking-42",
    });
  });

  it("renders a CSV export button for the active booking", () => {
    render(<BookingNotes />);

    expect(useFetcherMock).toHaveBeenCalled();
    const link = screen.getByRole("link", { name: "Export activity CSV" });
    expect(link).toHaveAttribute("download");
    expect(link).toHaveAttribute("href", "/bookings/booking-42/activity.csv");
  });

  it("names each comment's actions button after the comment's author", () => {
    useLoaderDataMock.mockReturnValue({
      booking: {
        id: "booking-42",
        notes: [
          {
            id: "booking-note-1",
            content: "Bring lenses",
            type: "COMMENT",
            createdAt: new Date(),
            user: { firstName: "Sam", lastName: "Example", displayName: null },
          },
        ],
      },
      mentionNames: {},
      mentionMemberIds: [],
    });

    render(<BookingNotes />);

    expect(
      screen.getByRole("button", { name: "Actions for comment by Sam Example" })
    ).toBeInTheDocument();
  });

  describe("while a comment is sending", () => {
    /** The fetcher holding a comment on its way to the server. */
    function sending(content: string) {
      const formData = new FormData();
      formData.set("content", content);
      useFetcherMock.mockReturnValue({
        Form: ({ children, ...props }: any) => (
          <form {...props}>{children}</form>
        ),
        state: "submitting",
        data: null,
        formData,
        submit: vi.fn(),
      } as never);
    }

    it("shows the comment above the saved ones", () => {
      sending("Lenses are packed");

      render(<BookingNotes />);

      const items = screen.getAllByRole("listitem");
      expect(items[0]).toHaveTextContent("Lenses are packed");
      expect(items[1]).toHaveTextContent("Bring lenses");
    });

    it("shows the first comment on a booking with none yet, instead of the empty state", () => {
      useLoaderDataMock.mockReturnValue({
        booking: { id: "booking-42", name: "Studio Session", notes: [] },
        mentionNames: {},
        mentionMemberIds: [],
      });
      sending("First comment here");

      render(<BookingNotes />);

      expect(screen.getByText("First comment here")).toBeInTheDocument();
      expect(screen.queryByAltText("Graphic for no notes")).toBeNull();
    });
  });

  describe("a link to one comment", () => {
    const scrollIntoView = vi.fn();

    beforeEach(() => {
      vi.useFakeTimers();
      // why: happy-dom does not lay out the page, so scrolling is observed
      Element.prototype.scrollIntoView = scrollIntoView;
      scrollIntoView.mockClear();
    });

    afterEach(() => {
      vi.useRealTimers();
      currentSearch = "";
    });

    it("gives each comment an anchor id built from its note id", () => {
      const { container } = render(<BookingNotes />);

      expect(container.querySelector("#comment-booking-note-1")).not.toBeNull();
    });

    it("scrolls to the linked comment, focuses it and tints it, then lets the tint fade", () => {
      currentSearch = "comment=booking-note-1";
      const { container } = render(<BookingNotes />);
      const comment = container.querySelector(
        "#comment-booking-note-1"
      ) as HTMLElement;

      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView).toHaveBeenCalledWith(
        expect.objectContaining({ block: "center" })
      );
      expect(document.activeElement).toBe(comment);
      expect(comment.className).toContain("bg-primary-50");

      act(() => {
        vi.advanceTimersByTime(3000);
      });
      expect(comment.className).toContain("bg-white");
      expect(comment.className).not.toContain("bg-primary-50");
    });

    it("does not scroll back, and still fades the tint, when the page's data reloads", () => {
      currentSearch = "comment=booking-note-1";
      const { container, rerender } = render(<BookingNotes />);

      // The loader answers again (after the mark-read call) with a new note.
      useLoaderDataMock.mockReturnValue({
        booking: {
          id: "booking-42",
          name: "Studio Session",
          notes: [
            {
              id: "booking-note-2",
              content: "New one",
              type: "COMMENT",
              createdAt: new Date(),
              dateDisplay: "Today",
            },
            {
              id: "booking-note-1",
              content: "Bring lenses",
              type: "COMMENT",
              createdAt: new Date(),
              dateDisplay: "Today",
            },
          ],
        },
        mentionNames: {},
        mentionMemberIds: [],
      });
      rerender(<BookingNotes />);
      act(() => {
        vi.advanceTimersByTime(3000);
      });

      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(
        container.querySelector("#comment-booking-note-1")?.className
      ).not.toContain("bg-primary-50");
    });

    it("still fades the tint under React's strict mode, which runs effects twice", () => {
      currentSearch = "comment=booking-note-1";
      const { container } = render(
        <StrictMode>
          <BookingNotes />
        </StrictMode>
      );
      const comment = container.querySelector("#comment-booking-note-1");
      expect(comment?.className).toContain("bg-primary-50");

      act(() => {
        vi.advanceTimersByTime(3000);
      });

      expect(comment?.className).not.toContain("bg-primary-50");
    });

    it("does nothing for a note that is not on the page", () => {
      currentSearch = "comment=someone-elses-note";
      render(<BookingNotes />);

      expect(scrollIntoView).not.toHaveBeenCalled();
    });
  });
});

describe("mergeMentionNames", () => {
  it("counts someone picked as a member until the loader names them", () => {
    expect(
      mergeMentionNames({
        picked: { "user-new": "New Person" },
        names: {},
        memberIds: [],
      })
    ).toEqual({ names: { "user-new": "New Person" }, memberIds: ["user-new"] });
  });

  it("lets the loader decide once it has answered, so someone who left is not linked", () => {
    expect(
      mergeMentionNames({
        picked: { "user-left": "Left Person", "user-sam": "Sam" },
        names: { "user-left": "Former member", "user-sam": "Sam" },
        memberIds: ["user-sam"],
      })
    ).toEqual({
      names: { "user-left": "Former member", "user-sam": "Sam" },
      memberIds: ["user-sam"],
    });
  });
});

describe("optimisticNoteContent", () => {
  const SAM = "5f0c8a52-3d0e-4a53-9a4e-1f6c2f1f8a01";

  /** A comment submission as the editor sends it. */
  const submission = (content: string, mentions: string[]) => {
    const formData = new FormData();
    formData.set("content", content);
    mentions.forEach((value, index) =>
      formData.set(`mentions[${index}]`, value)
    );
    return formData;
  };

  it("shows the comment being sent with its people and role groups as chips", () => {
    expect(
      optimisticNoteContent(
        submission("Ask @[0] and @[1] about the lens", [SAM, "role:BASE"])
      )
    ).toBe(
      `Ask ${buildMentionTag(SAM)} and ${buildMentionRoleTag(
        "BASE"
      )} about the lens`
    );
  });

  it("shows nothing for a comment the server would refuse", () => {
    // The same role twice in one comment is refused.
    expect(
      optimisticNoteContent(
        submission("@[0] and @[1]", ["role:BASE", "role:BASE"])
      )
    ).toBe("");
  });

  it("shows nothing for an empty submission", () => {
    expect(optimisticNoteContent(new FormData())).toBe("");
  });
});
