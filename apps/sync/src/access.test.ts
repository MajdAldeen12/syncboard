import {
  generateTicketKeys,
  importSigningKey,
  signTicket,
  type SigningKey,
  type TicketClaims,
  type VerifyingKey,
} from "@syncboard/core/ticket";
import { beforeAll, describe, expect, it } from "vitest";
import {
  ACCESS_HEADER,
  MAX_CONNECTION_MS,
  accessFromHeader,
  admit,
  connectionExpired,
  connectionLimitMs,
  mayEdit,
  parseAllowedOrigins,
  readAccess,
  verifyingKeyFrom,
  type RoomAccess,
} from "./access";

const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);
const ORIGIN = "http://127.0.0.1:3000";
const ALLOWED = parseAllowedOrigins(`${ORIGIN}, https://syncboard.example/`);

const CLAIMS: TicketClaims = {
  sub: "user-1",
  board: "demo",
  gen: 1,
  role: "editor",
  name: "Ana",
  color: "#2563eb",
};

let signing: SigningKey;
let verifying: VerifyingKey;
let publicKey: string;
let stranger: SigningKey;

beforeAll(async () => {
  const pair = await generateTicketKeys();
  publicKey = pair.publicKey;
  signing = await importSigningKey(pair.privateKey);
  verifying = await verifyingKeyFrom(pair.publicKey);
  stranger = await importSigningKey((await generateTicketKeys()).privateKey);
});

function upgrade(
  board: string,
  options: {
    ticket?: string;
    origin?: string | null;
    headers?: HeadersInit;
  } = {},
): Request {
  const url = new URL(`http://sync.test/parties/board/${board}`);
  url.searchParams.set("_pk", "connection-1");
  if (options.ticket !== undefined)
    url.searchParams.set("ticket", options.ticket);
  const headers = new Headers(options.headers);
  headers.set("upgrade", "websocket");
  const origin = options.origin === undefined ? ORIGIN : options.origin;
  if (origin !== null) headers.set("origin", origin);
  return new Request(url, { headers });
}

async function statusOf(
  result: Request | Response,
): Promise<number | "admitted"> {
  return result instanceof Response ? result.status : "admitted";
}

describe("parseAllowedOrigins", () => {
  it("reads a comma-separated list, ignoring spaces, case and trailing slashes", () => {
    expect([
      ...parseAllowedOrigins(" http://A.test/ ,https://b.test,, "),
    ]).toEqual(["http://a.test", "https://b.test"]);
  });

  it("allows nothing when the setting is missing", () => {
    expect(parseAllowedOrigins(undefined).size).toBe(0);
  });
});

describe("verifyingKeyFrom", () => {
  it("imports the key once per setting", async () => {
    expect(verifyingKeyFrom(publicKey)).toBe(verifyingKeyFrom(publicKey));
  });

  it("fails for a missing key without crashing later calls", async () => {
    await expect(verifyingKeyFrom(undefined)).rejects.toThrow("not set");
    await expect(verifyingKeyFrom(publicKey)).resolves.toBeDefined();
  });
});

describe("admit", () => {
  const options = () => ({
    board: "demo",
    allowedOrigins: ALLOWED,
    verifying,
    now: NOW,
  });

  it("lets a valid ticket from an allowed page through, with the claims for the room", async () => {
    const ticket = await signTicket(CLAIMS, signing, NOW);
    const result = await admit(upgrade("demo", { ticket }), options());

    expect(result).toBeInstanceOf(Request);
    const admitted = result as Request;
    expect(accessFromHeader(admitted.headers.get(ACCESS_HEADER))).toEqual({
      userId: "user-1",
      role: "editor",
      name: "Ana",
      color: "#2563eb",
      generation: 1,
    });
    // Still an upgrade, still the same room and connection id.
    expect(admitted.headers.get("upgrade")).toBe("websocket");
    const url = new URL(admitted.url);
    expect(url.pathname).toBe("/parties/board/demo");
    expect(url.searchParams.get("_pk")).toBe("connection-1");
  });

  it("takes the ticket out of the URL the room keeps", async () => {
    const ticket = await signTicket(CLAIMS, signing, NOW);
    const admitted = (await admit(
      upgrade("demo", { ticket }),
      options(),
    )) as Request;
    expect(admitted.url).not.toContain(ticket);
    expect(new URL(admitted.url).searchParams.has("ticket")).toBe(false);
  });

  it("replaces whatever a client sent as the claims header", async () => {
    const ticket = await signTicket(
      { ...CLAIMS, role: "viewer" },
      signing,
      NOW,
    );
    const forged = JSON.stringify({ ...CLAIMS, role: "owner" });
    const admitted = (await admit(
      upgrade("demo", { ticket, headers: { [ACCESS_HEADER]: forged } }),
      options(),
    )) as Request;
    expect(accessFromHeader(admitted.headers.get(ACCESS_HEADER))?.role).toBe(
      "viewer",
    );
  });

  it("refuses a page on another origin, and a request with no origin", async () => {
    const ticket = await signTicket(CLAIMS, signing, NOW);
    for (const origin of ["https://evil.test", "http://127.0.0.1:3001", null]) {
      expect(
        await statusOf(
          await admit(upgrade("demo", { ticket, origin }), options()),
        ),
      ).toBe(403);
    }
  });

  it("accepts an allowed origin whatever its case", async () => {
    const ticket = await signTicket(CLAIMS, signing, NOW);
    const result = await admit(
      upgrade("demo", { ticket, origin: "HTTPS://SyncBoard.example" }),
      options(),
    );
    expect(await statusOf(result)).toBe("admitted");
  });

  it("refuses a request with no ticket", async () => {
    expect(await statusOf(await admit(upgrade("demo"), options()))).toBe(401);
    expect(
      await statusOf(await admit(upgrade("demo", { ticket: "" }), options())),
    ).toBe(401);
  });

  it("refuses an expired ticket", async () => {
    const ticket = await signTicket(CLAIMS, signing, NOW - 2 * 60_000);
    expect(
      await statusOf(await admit(upgrade("demo", { ticket }), options())),
    ).toBe(401);
  });

  it("refuses a ticket signed with another key", async () => {
    const ticket = await signTicket(CLAIMS, stranger, NOW);
    expect(
      await statusOf(await admit(upgrade("demo", { ticket }), options())),
    ).toBe(401);
  });

  it("refuses a ticket for another board", async () => {
    const ticket = await signTicket(
      { ...CLAIMS, board: "other" },
      signing,
      NOW,
    );
    expect(
      await statusOf(await admit(upgrade("demo", { ticket }), options())),
    ).toBe(403);
  });

  it("refuses everyone while the server has no key", async () => {
    const ticket = await signTicket(CLAIMS, signing, NOW);
    const result = await admit(upgrade("demo", { ticket }), {
      ...options(),
      verifying: null,
    });
    expect(await statusOf(result)).toBe(503);
  });

  it("checks the origin before the ticket, so a page elsewhere learns nothing about tickets", async () => {
    const result = await admit(
      upgrade("demo", { ticket: "forged", origin: "https://evil.test" }),
      options(),
    );
    expect(await statusOf(result)).toBe(403);
  });
});

describe("access held by the room", () => {
  const ACCESS: RoomAccess = {
    userId: "user-1",
    role: "viewer",
    name: "Ana",
    color: "#2563eb",
    generation: 3,
  };

  it("is read back from the header only when it makes sense", () => {
    expect(accessFromHeader(null)).toBeNull();
    expect(accessFromHeader("not json")).toBeNull();
    expect(
      accessFromHeader(JSON.stringify({ ...CLAIMS, role: "admin" })),
    ).toBeNull();
  });

  it("is read back from the connection's attachment", () => {
    expect(readAccess(ACCESS)).toEqual(ACCESS);
    expect(readAccess(null)).toBeNull();
    expect(readAccess({ ...ACCESS, role: "superuser" })).toBeNull();
    expect(readAccess({ ...ACCESS, generation: 0 })).toBeNull();
  });

  it("lets owners and editors change the document, never viewers or nobody", () => {
    expect(mayEdit({ ...ACCESS, role: "owner" })).toBe(true);
    expect(mayEdit({ ...ACCESS, role: "editor" })).toBe(true);
    expect(mayEdit({ ...ACCESS, role: "viewer" })).toBe(false);
    expect(mayEdit(null)).toBe(false);
  });
});

describe("connectionExpired", () => {
  it("ends a connection after thirty minutes", () => {
    expect(MAX_CONNECTION_MS).toBe(30 * 60 * 1_000);
    expect(connectionExpired(NOW, NOW + MAX_CONNECTION_MS - 1)).toBe(false);
    expect(connectionExpired(NOW, NOW + MAX_CONNECTION_MS)).toBe(true);
  });

  it("ends a connection whose start is unknown", () => {
    expect(connectionExpired(Number.NaN, NOW)).toBe(true);
  });
});

describe("connectionLimitMs", () => {
  it("is thirty minutes on a real server, whatever it is told", () => {
    expect(
      connectionLimitMs({ allowTestBoards: false, testLimit: "1000" }),
    ).toBe(MAX_CONNECTION_MS);
  });

  it("can be shortened on a server with test boards switched on", () => {
    expect(
      connectionLimitMs({ allowTestBoards: true, testLimit: "1000" }),
    ).toBe(1_000);
    expect(connectionExpired(NOW, NOW + 1_000, 1_000)).toBe(true);
  });

  it("stays thirty minutes when the test setting is missing or nonsense", () => {
    for (const testLimit of [undefined, "", "soon", "-5", "0"]) {
      expect(connectionLimitMs({ allowTestBoards: true, testLimit })).toBe(
        MAX_CONNECTION_MS,
      );
    }
  });
});
