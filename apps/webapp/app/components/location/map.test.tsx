/**
 * The location map is optional: an instance without a MapTiler token shows no
 * map instead of failing.
 *
 * @see {@link file://./map.tsx}
 */
import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ShelfMap } from "./map";

// why: env values are read once at import; this pins the no-token case.
vi.mock("~/utils/env", () => ({ MAPTILER_TOKEN: undefined }));

describe("ShelfMap", () => {
  it("renders nothing when no MapTiler token is configured", () => {
    const { container } = render(<ShelfMap latitude={52.37} longitude={4.9} />);

    expect(container.innerHTML).toBe("");
  });
});
