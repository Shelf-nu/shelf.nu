/**
 * Tests for whose picker lists a browser tab keeps.
 *
 * @see {@link file://./mention-candidate-cache.ts}
 */
import { describe, expect, it, vi } from "vitest";
import {
  candidateCache,
  candidateListeners,
  keepMentionCandidatesFor,
} from "./mention-candidate-cache";

describe("keepMentionCandidatesFor", () => {
  it("keeps the lists for the same user; for another it drops them and has open editors load theirs again", () => {
    const entry = { loadedAt: 0, request: Promise.resolve([]) };
    const reload = vi.fn();
    candidateListeners.set("/api/picker", new Set([reload]));
    keepMentionCandidatesFor("user-a");
    candidateCache.set("/api/picker", entry);

    keepMentionCandidatesFor("user-a");
    expect(candidateCache.get("/api/picker")).toBe(entry);
    expect(reload).not.toHaveBeenCalled();

    keepMentionCandidatesFor("user-b");
    expect(candidateCache.size).toBe(0);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledWith({ dropList: true });
  });
});
