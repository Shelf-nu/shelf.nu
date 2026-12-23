import { describe, expect, it } from "vitest";
import {
  candidateCache,
  keepMentionCandidatesFor,
} from "./mention-candidate-cache";

describe("keepMentionCandidatesFor", () => {
  it("keeps the lists for the same user and drops them for another", () => {
    const entry = { loadedAt: 0, request: Promise.resolve([]) };
    keepMentionCandidatesFor("user-a");
    candidateCache.set("/api/picker", entry);

    keepMentionCandidatesFor("user-a");
    expect(candidateCache.get("/api/picker")).toBe(entry);

    keepMentionCandidatesFor("user-b");
    expect(candidateCache.size).toBe(0);
  });
});
