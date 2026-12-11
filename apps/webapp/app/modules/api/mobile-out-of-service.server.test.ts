// @vitest-environment node
/**
 * The mobile envelope for an out-of-service refusal: read from the guard's
 * error however a service wrapped it, with the guard's own sentence and the
 * refused ids, and `null` for any other error so the route answers as usual.
 *
 * @see {@link file://./mobile-out-of-service.server.ts}
 */
import { ShelfError, makeShelfError } from "~/utils/error";
import { assertAssetsAreInService } from "~/utils/org-validation.server";
import { mobileOutOfServiceRefusalFrom } from "./mobile-out-of-service.server";

// why: importing the guard pulls in the Prisma client; the guard reads through
// the fake client passed to it, so the global one stays hollow.
vitest.mock("~/database/db.server", () => ({ db: {} }));

/** The refusal `assertAssetsAreInService` throws for one broken camera. */
async function guardRefusal(): Promise<unknown> {
  const tx = {
    asset: {
      findMany: vitest.fn().mockResolvedValue([{ id: "a1", title: "Camera" }]),
    },
  } as never;
  return assertAssetsAreInService(
    {
      assetIds: ["a1", "a2"],
      organizationId: "org-1",
      action: "custody",
    },
    tx
  ).catch((e: unknown) => e);
}

describe("mobileOutOfServiceRefusalFrom", () => {
  it("reads the guard's refusal through a service's wrapper and makeShelfError", async () => {
    const refusal = await guardRefusal();
    // A service catch block keeps the refusal as the cause and replaces its
    // additionalData with its own.
    const wrapped = new ShelfError({
      cause: refusal,
      message: "Something went wrong while assigning custody.",
      additionalData: { organizationId: "org-1" },
      label: "Assets",
    });

    expect(
      mobileOutOfServiceRefusalFrom(makeShelfError(wrapped, { userId: "u1" }))
    ).toEqual({
      message:
        '"Camera" is out of service and cannot be put into custody. Remove it from the list and try again.',
      reason: "out-of-service",
      outOfServiceAssetIds: ["a1"],
    });
  });

  it("carries the refused kits when the refusal is about kits", () => {
    const kitRefusal = new ShelfError({
      cause: null,
      message:
        'Kit "Camera Kit" cannot be checked out because "Lens" is out of service.',
      label: "Kit",
      status: 400,
      additionalData: {
        reason: "out-of-service",
        outOfServiceKitIds: ["k1"],
        outOfServiceAssetIds: ["a2"],
      },
    });

    expect(mobileOutOfServiceRefusalFrom(kitRefusal)).toEqual({
      message:
        'Kit "Camera Kit" cannot be checked out because "Lens" is out of service.',
      reason: "out-of-service",
      outOfServiceAssetIds: ["a2"],
      outOfServiceKitIds: ["k1"],
    });
  });

  it("answers null for any other refusal, the archived one included", () => {
    const archived = new ShelfError({
      cause: null,
      message: '"Camera" is archived. Remove it from the list and try again.',
      label: "Request validation",
      status: 400,
      additionalData: { archivedAssetIds: ["a1"] },
    });

    expect(mobileOutOfServiceRefusalFrom(archived)).toBeNull();
    expect(mobileOutOfServiceRefusalFrom(new Error("boom"))).toBeNull();
  });
});
