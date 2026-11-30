import {
  SignJWT,
  base64url,
  decodeJwt,
  exportPKCS8,
  generateKeyPair,
} from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import {
  GUEST_TOKEN_LIFETIME_S,
  TICKET_LIFETIME_S,
  generateTicketKeys,
  importSigningKey,
  importVerifyingKey,
  signGuestToken,
  signTicket,
  verifyGuestToken,
  verifyTicket,
  type SigningKey,
  type TicketClaims,
  type VerifyingKey,
} from "./index";

const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);
const SECOND = 1_000;

const CLAIMS: TicketClaims = {
  sub: "guest-0123456789abcdef",
  board: "demo",
  gen: 1,
  role: "editor",
  name: "Quiet Otter",
  color: "#2563eb",
};

let signing: SigningKey;
let verifying: VerifyingKey;
let strangerSigning: SigningKey;

beforeAll(async () => {
  const pair = await generateTicketKeys();
  signing = await importSigningKey(pair.privateKey);
  verifying = await importVerifyingKey(pair.publicKey);
  const stranger = await generateTicketKeys();
  strangerSigning = await importSigningKey(stranger.privateKey);
});

/** A token with any payload, signed with the right key, bypassing the checks in signTicket. */
async function signRaw(
  payload: Record<string, unknown>,
  options: { audience?: string; issuer?: string; lifetime?: number } = {},
): Promise<string> {
  const issuedAt = Math.floor(NOW / SECOND);
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "EdDSA" })
    .setIssuer(options.issuer ?? "syncboard-web")
    .setAudience(options.audience ?? "syncboard-sync")
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + (options.lifetime ?? TICKET_LIFETIME_S))
    .sign(signing.key);
}

describe("keys", () => {
  it("are base64 text, one line each, that import back", async () => {
    const pair = await generateTicketKeys();
    for (const text of [pair.privateKey, pair.publicKey]) {
      expect(text).toMatch(/^[A-Za-z0-9+/]+=*$/);
    }
    await expect(importSigningKey(pair.privateKey)).resolves.toBeDefined();
    await expect(importVerifyingKey(pair.publicKey)).resolves.toBeDefined();
  });

  it("name the setting but never repeat its value when they cannot be read", async () => {
    const secret = "bm90LWEta2V5LWF0LWFsbA";
    await expect(importSigningKey(secret)).rejects.toThrow(
      "SYNC_TICKET_PRIVATE_KEY",
    );
    await expect(importSigningKey(secret)).rejects.not.toThrow(secret);
    await expect(importVerifyingKey(secret)).rejects.toThrow(
      "SYNC_TICKET_PUBLIC_KEY",
    );
  });

  it("refuse an empty setting", async () => {
    await expect(importSigningKey("")).rejects.toThrow("is not set");
    await expect(importVerifyingKey(undefined)).rejects.toThrow("is not set");
  });

  it("refuse a key of another kind", async () => {
    // An elliptic-curve key is a valid key, but not an Ed25519 one.
    const { privateKey } = await generateKeyPair("ES256", {
      extractable: true,
    });
    const pem = await exportPKCS8(privateKey);
    const base64 = pem.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
    await expect(importSigningKey(base64)).rejects.toThrow(
      "SYNC_TICKET_PRIVATE_KEY",
    );
  });

  it("give the matching public key with the private one", async () => {
    const token = await signTicket(CLAIMS, signing, NOW);
    const check = await verifyTicket(token, signing.verifying, {
      board: "demo",
      now: NOW,
    });
    expect(check.ok).toBe(true);
  });
});

describe("sync tickets", () => {
  it("carry the claims to the sync server", async () => {
    const token = await signTicket(CLAIMS, signing, NOW);
    const check = await verifyTicket(token, verifying, {
      board: "demo",
      now: NOW,
    });
    expect(check).toEqual({
      ok: true,
      claims: CLAIMS,
      expiresAt: NOW + TICKET_LIFETIME_S * SECOND,
    });
  });

  it("last sixty seconds", () => {
    expect(TICKET_LIFETIME_S).toBe(60);
  });

  it("are accepted until they expire, give or take a few seconds of clock difference", async () => {
    const token = await signTicket(CLAIMS, signing, NOW);
    const at = (ms: number) =>
      verifyTicket(token, verifying, { board: "demo", now: ms });

    expect((await at(NOW + 59 * SECOND)).ok).toBe(true);
    expect((await at(NOW + 64 * SECOND)).ok).toBe(true);
    expect(await at(NOW + 66 * SECOND)).toEqual({
      ok: false,
      reason: "expired",
    });
  });

  it("are refused before they were issued, beyond the same allowance", async () => {
    const token = await signTicket(CLAIMS, signing, NOW);
    const check = await verifyTicket(token, verifying, {
      board: "demo",
      now: NOW - 30 * SECOND,
    });
    expect(check).toEqual({ ok: false, reason: "malformed" });
  });

  it("are refused for any other board", async () => {
    const token = await signTicket(CLAIMS, signing, NOW);
    expect(
      await verifyTicket(token, verifying, { board: "demo2", now: NOW }),
    ).toEqual({ ok: false, reason: "wrong-board" });
    expect(
      await verifyTicket(token, verifying, { board: "Demo", now: NOW }),
    ).toEqual({ ok: false, reason: "wrong-board" });
  });

  it("are refused when signed with another key", async () => {
    const token = await signTicket(CLAIMS, strangerSigning, NOW);
    expect(
      await verifyTicket(token, verifying, { board: "demo", now: NOW }),
    ).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("are refused when their claims were changed after signing", async () => {
    const token = await signTicket({ ...CLAIMS, role: "viewer" }, signing, NOW);
    const [header, payload, signature] = token.split(".");
    const claims = decodeJwt(token);
    const promoted = base64url.encode(
      JSON.stringify({ ...claims, role: "owner" }),
    );
    expect(payload).not.toBe(promoted);

    expect(
      await verifyTicket(`${header}.${promoted}.${signature}`, verifying, {
        board: "demo",
        now: NOW,
      }),
    ).toEqual({ ok: false, reason: "bad-signature" });
  });

  it("are refused unsigned", async () => {
    const header = base64url.encode(JSON.stringify({ alg: "none" }));
    const payload = base64url.encode(
      JSON.stringify({
        ...CLAIMS,
        aud: "syncboard-sync",
        iat: NOW / SECOND,
        exp: NOW / SECOND + 60,
      }),
    );

    const check = await verifyTicket(`${header}.${payload}.`, verifying, {
      board: "demo",
      now: NOW,
    });
    expect(check.ok).toBe(false);
  });

  it("are refused when they are not tickets at all", async () => {
    for (const token of ["", "not a ticket", "a.b.c", "x".repeat(5_000)]) {
      expect(
        await verifyTicket(token, verifying, { board: "demo", now: NOW }),
      ).toEqual({ ok: false, reason: "malformed" });
    }
  });

  it("are refused when they are a guest's token instead", async () => {
    const guestToken = await signGuestToken(
      { id: CLAIMS.sub, name: CLAIMS.name, color: CLAIMS.color },
      signing,
      NOW,
    );
    expect(
      await verifyTicket(guestToken, verifying, { board: "demo", now: NOW }),
    ).toEqual({ ok: false, reason: "malformed" });
  });

  it("are refused, though signed, when they come from another issuer or for another audience", async () => {
    for (const options of [{ issuer: "someone-else" }, { audience: "other" }]) {
      const token = await signRaw({ ...CLAIMS }, options);
      expect(
        await verifyTicket(token, verifying, { board: "demo", now: NOW }),
      ).toEqual({ ok: false, reason: "malformed" });
    }
    // The same helper with the defaults makes a ticket that passes.
    const token = await signRaw({ ...CLAIMS });
    expect(
      (await verifyTicket(token, verifying, { board: "demo", now: NOW })).ok,
    ).toBe(true);
  });

  it("are refused, though signed, when they last longer than a ticket may", async () => {
    const token = await signRaw(
      { ...CLAIMS },
      { lifetime: TICKET_LIFETIME_S * 60 },
    );
    expect(
      await verifyTicket(token, verifying, { board: "demo", now: NOW }),
    ).toEqual({ ok: false, reason: "malformed" });
  });

  describe("are refused, though signed, when a claim is", () => {
    const cases: [string, Record<string, unknown>][] = [
      ["an unknown role", { role: "admin" }],
      ["a role from the object prototype", { role: "constructor" }],
      ["no role", { role: undefined }],
      ["a generation of zero", { gen: 0 }],
      ["a fractional generation", { gen: 1.5 }],
      ["a generation as text", { gen: "1" }],
      ["an empty subject", { sub: "" }],
      ["an overlong subject", { sub: "x".repeat(65) }],
      ["a colour that is not plain hex", { color: "red; background: url(x)" }],
      ["an empty name", { name: "   " }],
      ["a board that is not text", { board: 7 }],
    ];
    for (const [label, change] of cases) {
      it(label, async () => {
        const token = await signRaw({ ...CLAIMS, ...change });
        expect(
          await verifyTicket(token, verifying, { board: "demo", now: NOW }),
        ).toEqual({ ok: false, reason: "malformed" });
      });
    }
  });

  it("cut an overlong name and lower-case the colour, as presence does", async () => {
    const token = await signRaw({
      ...CLAIMS,
      name: `${"A".repeat(50)}`,
      color: "#2563EB",
    });
    const check = await verifyTicket(token, verifying, {
      board: "demo",
      now: NOW,
    });
    expect(check.ok && check.claims.name).toBe("A".repeat(40));
    expect(check.ok && check.claims.color).toBe("#2563eb");
  });

  it("carry nothing beyond the claims", async () => {
    const token = await signRaw({ ...CLAIMS, admin: true });
    const check = await verifyTicket(token, verifying, {
      board: "demo",
      now: NOW,
    });
    expect(check.ok && Object.keys(check.claims).sort()).toEqual(
      ["board", "color", "gen", "name", "role", "sub"].sort(),
    );
  });

  it("cannot be signed with claims a sync server would refuse", async () => {
    await expect(
      signTicket({ ...CLAIMS, role: "admin" as "owner" }, signing, NOW),
    ).rejects.toThrow();
    await expect(
      signTicket({ ...CLAIMS, gen: 0 }, signing, NOW),
    ).rejects.toThrow();
    await expect(
      signTicket({ ...CLAIMS, color: "blue" }, signing, NOW),
    ).rejects.toThrow();
  });
});

describe("guest tokens", () => {
  const GUEST = { id: "guest-abc", name: "Brisk Heron", color: "#7c3aed" };

  it("give back the guest they were signed for", async () => {
    const token = await signGuestToken(GUEST, signing, NOW);
    expect(await verifyGuestToken(token, signing.verifying, NOW)).toEqual(
      GUEST,
    );
  });

  it("last about a year, the longest a browser keeps a cookie", async () => {
    expect(GUEST_TOKEN_LIFETIME_S).toBe(400 * 24 * 60 * 60);
    const token = await signGuestToken(GUEST, signing, NOW);
    const later = NOW + (GUEST_TOKEN_LIFETIME_S + 10) * SECOND;
    expect(await verifyGuestToken(token, signing.verifying, later)).toBeNull();
  });

  it("are refused when signed with another key", async () => {
    const token = await signGuestToken(GUEST, strangerSigning, NOW);
    expect(await verifyGuestToken(token, verifying, NOW)).toBeNull();
  });

  it("are refused when they are a sync ticket instead", async () => {
    const ticket = await signTicket(CLAIMS, signing, NOW);
    expect(await verifyGuestToken(ticket, verifying, NOW)).toBeNull();
  });

  it("are refused when they are not tokens at all", async () => {
    expect(await verifyGuestToken("", verifying, NOW)).toBeNull();
    expect(await verifyGuestToken("nonsense", verifying, NOW)).toBeNull();
  });
});
