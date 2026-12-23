/**
 * The encrypted session cookie.
 *
 * The session cookie holds the user's Supabase tokens. This module builds the
 * cookie object the session storage reads and writes, with the value
 * encrypted (AES-256-GCM) so the tokens are not readable by anything that
 * sees the cookie: a browser extension, a proxy log, a copied request.
 *
 * Two formats are read, one is written:
 *
 * - `v1.<payload>`: the encrypted format, and the only one written.
 * - anything else: the signed, unencrypted format older releases wrote. It is
 *   still accepted so a signed-in browser stays signed in, and is replaced by
 *   the encrypted format the next time the session is committed.
 *
 * The key is derived from `SESSION_SECRET`, so rotating that secret signs
 * everyone out, as it does for the signed format.
 *
 * @see {@link file://./session.ts}
 */
import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { parse, serialize } from "cookie";
import type { Cookie, CookieOptions } from "react-router";
import { createCookie } from "react-router";

/** Marks a cookie value as the encrypted format, version 1. */
const ENCRYPTED_PREFIX = "v1.";

/** AES-GCM nonce length in bytes. */
const IV_BYTES = 12;

/** AES-GCM authentication tag length in bytes. */
const TAG_BYTES = 16;

/** Options for {@link createEncryptedCookie}. */
type EncryptedCookieOptions = Omit<CookieOptions, "secrets"> & {
  /** The secret the encryption key is derived from, and the legacy signing secret */
  secret: string;
};

/**
 * Derives the cookie encryption key from the session secret. The cookie name
 * is part of the derivation, so two cookies never share a key.
 *
 * @param secret - `SESSION_SECRET`
 * @param name - The cookie name
 * @returns A 32-byte key
 */
function deriveKey(secret: string, name: string): Buffer {
  return Buffer.from(
    hkdfSync("sha256", secret, "", `shelf-session-cookie:v1:${name}`, 32)
  );
}

/**
 * Encrypts a session value.
 *
 * @param value - The session data
 * @param key - The key from {@link deriveKey}
 * @returns `v1.` followed by base64url of nonce, tag and ciphertext
 */
function encrypt(value: unknown, key: Buffer): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(value), "utf8"),
    cipher.final(),
  ]);
  return (
    ENCRYPTED_PREFIX +
    Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url")
  );
}

/**
 * Decrypts a value {@link encrypt} produced.
 *
 * @param payload - The cookie value, with its `v1.` prefix
 * @param key - The key from {@link deriveKey}
 * @returns The session data, or `null` when the value was not produced with
 *   this key or was changed
 */
function decrypt(payload: string, key: Buffer): unknown {
  try {
    const raw = Buffer.from(
      payload.slice(ENCRYPTED_PREFIX.length),
      "base64url"
    );
    if (raw.length < IV_BYTES + TAG_BYTES) return null;
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      raw.subarray(0, IV_BYTES)
    );
    decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    const plaintext = Buffer.concat([
      decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)),
      decipher.final(),
    ]).toString("utf8");
    return JSON.parse(plaintext);
  } catch {
    return null;
  }
}

/**
 * Creates a cookie whose value is encrypted, for use as the `cookie` of
 * `createCookieSessionStorage`.
 *
 * @param name - The cookie name
 * @param options - The cookie attributes and the secret
 * @returns A cookie object with the interface the session storage expects
 */
export function createEncryptedCookie(
  name: string,
  { secret, ...attributes }: EncryptedCookieOptions
): Cookie {
  const key = deriveKey(secret, name);
  /** Reads the signed format older releases wrote. Never used to write. */
  const legacy = createCookie(name, { ...attributes, secrets: [secret] });

  return {
    name,
    // The encrypted value is authenticated, which is what "signed" stands
    // for here: a changed cookie is rejected.
    isSigned: true,
    get expires() {
      return legacy.expires;
    },
    async parse(cookieHeader, parseOptions) {
      if (!cookieHeader) return null;
      const value = parse(cookieHeader, parseOptions)[name];
      if (value === undefined) return null;
      if (value === "") return "";
      if (value.startsWith(ENCRYPTED_PREFIX)) return decrypt(value, key);
      return legacy.parse(cookieHeader, parseOptions);
    },
    // Only async to match the interface; encryption itself is synchronous.
    // eslint-disable-next-line @typescript-eslint/require-await
    async serialize(value, serializeOptions) {
      return serialize(name, value === "" ? "" : encrypt(value, key), {
        ...attributes,
        ...serializeOptions,
      });
    },
  };
}
