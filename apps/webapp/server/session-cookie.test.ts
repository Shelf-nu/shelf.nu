/**
 * The session cookie is encrypted, still reads the signed format older
 * releases wrote, and rejects anything changed or made with another secret.
 *
 * @see {@link file://./session-cookie.ts}
 */
import { createCookie, createCookieSessionStorage } from "react-router";
import { describe, expect, it } from "vitest";
import { createEncryptedCookie } from "./session-cookie";

const SECRET = "test-session-secret";
const NAME = "__authSession";
const ATTRIBUTES = {
  httpOnly: true,
  path: "/",
  sameSite: "lax" as const,
  secure: true,
};

/** A session like the one a signed-in browser carries. */
const AUTH = {
  accessToken: "access-token-value",
  refreshToken: "refresh-token-value",
  userId: "user-1",
  email: "test@example.com",
  expiresIn: 3600,
  expiresAt: 1_800_000_000,
};

/** A storage over the encrypted cookie, as the server builds it. */
function storage(secret = SECRET) {
  return createCookieSessionStorage({
    cookie: createEncryptedCookie(NAME, { ...ATTRIBUTES, secret }),
  });
}

/** Turns a `Set-Cookie` header into the `Cookie` header a browser sends back. */
function asRequestCookie(setCookie: string) {
  return setCookie.split(";")[0];
}

/** Commits a session holding `AUTH` and returns its `Set-Cookie` header. */
async function committed(secret = SECRET) {
  const { getSession, commitSession } = storage(secret);
  const session = await getSession();
  session.set("auth", AUTH);
  return commitSession(session);
}

describe("createEncryptedCookie", () => {
  it("reads back what it wrote", async () => {
    const setCookie = await committed();

    const session = await storage().getSession(asRequestCookie(setCookie));

    expect(session.get("auth")).toEqual(AUTH);
  });

  it("does not expose the session in the cookie value", async () => {
    const setCookie = await committed();
    const value = asRequestCookie(setCookie).slice(NAME.length + 1);

    expect(value.startsWith("v1.")).toBe(true);
    // The signed format carries the JSON in base64: decode every way a
    // reader could, and the tokens must not be there.
    const decoded = [
      value,
      Buffer.from(value.slice(3), "base64url").toString("latin1"),
      Buffer.from(value, "base64").toString("latin1"),
    ].join("\n");
    expect(decoded).not.toContain(AUTH.accessToken);
    expect(decoded).not.toContain(AUTH.refreshToken);
    expect(decoded).not.toContain(AUTH.email);
  });

  it("keeps the cookie attributes and the options given at commit", async () => {
    const { getSession, commitSession } = storage();
    const session = await getSession();
    session.set("auth", AUTH);

    const setCookie = await commitSession(session, { maxAge: 60 });

    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("Max-Age=60");
  });

  it("writes a different value each time, for the same session", async () => {
    expect(await committed()).not.toBe(await committed());
  });

  it("still reads the signed cookie an older release wrote", async () => {
    const legacy = createCookieSessionStorage({
      cookie: createCookie(NAME, { ...ATTRIBUTES, secrets: [SECRET] }),
    });
    const old = await legacy.getSession();
    old.set("auth", AUTH);
    const setCookie = await legacy.commitSession(old);

    const session = await storage().getSession(asRequestCookie(setCookie));

    expect(session.get("auth")).toEqual(AUTH);
    // The next commit replaces it with the encrypted format.
    const rewritten = await storage().commitSession(session);
    expect(asRequestCookie(rewritten)).toContain(`${NAME}=v1.`);
  });

  it("treats a cookie made with another secret as no session", async () => {
    const setCookie = await committed("another-secret");

    const session = await storage().getSession(asRequestCookie(setCookie));

    expect(session.get("auth")).toBeUndefined();
  });

  it("treats a changed cookie as no session", async () => {
    const cookie = asRequestCookie(await committed());
    // Flip one character in the middle of the encrypted value.
    const at = cookie.length - 20;
    const changed =
      cookie.slice(0, at) +
      (cookie[at] === "A" ? "B" : "A") +
      cookie.slice(at + 1);

    const session = await storage().getSession(changed);

    expect(session.get("auth")).toBeUndefined();
  });

  it("treats a cut-off or garbage value as no session", async () => {
    for (const value of ["v1.", "v1.AAAA", "v1.not base64 at all"]) {
      const session = await storage().getSession(`${NAME}=${value}`);
      expect(session.get("auth")).toBeUndefined();
    }
  });

  it("expires the cookie when the session is destroyed", async () => {
    const { getSession, destroySession } = storage();

    const setCookie = await destroySession(await getSession());

    expect(setCookie).toContain(`${NAME}=;`);
    expect(setCookie).toContain("Expires=Thu, 01 Jan 1970");
  });

  it("is no larger than the signed format for the same session", async () => {
    const legacy = createCookieSessionStorage({
      cookie: createCookie(NAME, { ...ATTRIBUTES, secrets: [SECRET] }),
    });
    const old = await legacy.getSession();
    old.set("auth", AUTH);

    // Browsers drop a cookie over 4096 bytes, so encryption must not cost
    // more room than the format it replaces (a small fixed overhead aside).
    const encrypted = (await committed()).length;
    const signed = (await legacy.commitSession(old)).length;
    expect(encrypted).toBeLessThanOrEqual(signed + 16);
  });
});
