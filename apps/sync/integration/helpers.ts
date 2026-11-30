import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { request as httpRequest } from "node:http";
import { readBoardState } from "@syncboard/core/board-doc";
import {
  generateTicketKeys,
  importSigningKey,
  signTicket,
  type SigningKey,
  type TicketClaims,
  type TicketKeyPair,
} from "@syncboard/core/ticket";
import YProvider from "y-partyserver/provider";
import * as Y from "yjs";
import { redact } from "../src/timeout";

const SYNC_DIR = fileURLToPath(new URL("..", import.meta.url));
const WRANGLER = join(
  SYNC_DIR,
  "node_modules",
  "wrangler",
  "bin",
  "wrangler.js",
);

/** The settings file a developer keeps the database connection string in. */
export const DEV_VARS = join(SYNC_DIR, ".dev.vars");
/** A settings file with no database: boards stay in Durable Object storage. */
export const WITHOUT_DATABASE = join(SYNC_DIR, "without-database.vars");

/**
 * The development database's connection string from apps/sync/.dev.vars,
 * or null where there is none, as in CI. Never printed.
 */
export function devDatabaseUrl(): string | null {
  if (!existsSync(DEV_VARS)) return null;
  const url = parseEnv(readFileSync(DEV_VARS, "utf8")).DATABASE_URL;
  return url ? url : null;
}

/** The page the test clients pretend to be on. The servers allow only it. */
export const TEST_ORIGIN = "http://127.0.0.1:3999";

let keys: Promise<{ pair: TicketKeyPair; signing: SigningKey }> | null = null;

/** A ticket key pair made for this test run. The servers get its public half. */
export function testKeys(): Promise<{
  pair: TicketKeyPair;
  signing: SigningKey;
}> {
  keys ??= generateTicketKeys().then(async (pair) => ({
    pair,
    signing: await importSigningKey(pair.privateKey),
  }));
  return keys;
}

/** An editor on `board`, unless `claims` says otherwise. */
export async function ticketFor(
  board: string,
  claims: Partial<TicketClaims> = {},
  now: number = Date.now(),
): Promise<string> {
  const { signing } = await testKeys();
  return signTicket(
    {
      sub: "integration-test",
      board,
      gen: 1,
      role: "editor",
      name: "Integration Test",
      color: "#2563eb",
      ...claims,
    },
    signing,
    now,
  );
}

/** A folder that is deleted again with `cleanUp`. */
export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `syncboard-${prefix}-`));
}

export function cleanUp(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}

/** A settings file in a temporary folder, for a server given a database. */
export function varsFile(dir: string, vars: Record<string, string>): string {
  const file = join(dir, "test.vars");
  writeFileSync(
    file,
    Object.entries(vars)
      .map(([key, value]) => `${key}=${value}`)
      .join("\n"),
  );
  return file;
}

export interface SyncServer {
  readonly host: string;
  /** Everything the server printed so far, without `secret`. */
  output(): string;
  /** Whether anything the server printed contains `secret` or its password. */
  printedSecret(): boolean;
  stop(): Promise<void>;
}

/**
 * Starts the real sync server under `wrangler dev`, with its Durable Object
 * storage in `persistTo` and its settings from `envFile` (instead of
 * .dev.vars). Starting again with the same `persistTo` is a restart that
 * keeps the rooms' own storage; a fresh folder is a server whose storage
 * is gone.
 */
export async function startSyncServer(options: {
  port: number;
  persistTo: string;
  envFile: string;
  /** Kept out of `output()`: the connection string in `envFile`, if any. */
  secret?: string;
  /** Lets the server make throwaway `test-*` boards. */
  allowTestBoards?: boolean;
  /** More settings, given to wrangler with --var. */
  vars?: Record<string, string>;
}): Promise<SyncServer> {
  const host = `127.0.0.1:${options.port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    WRANGLER_SEND_METRICS: "false",
  };
  delete env.DATABASE_URL;
  const { pair } = await testKeys();
  const child = spawn(
    process.execPath,
    [
      WRANGLER,
      "dev",
      "--ip",
      "127.0.0.1",
      "--port",
      String(options.port),
      "--persist-to",
      options.persistTo,
      "--env-file",
      options.envFile,
      // These take precedence over the settings file, a developer's
      // .dev.vars included: the tests sign their own tickets.
      "--var",
      `SYNC_TICKET_PUBLIC_KEY:${pair.publicKey}`,
      "--var",
      `ALLOWED_ORIGINS:${TEST_ORIGIN}`,
      ...(options.allowTestBoards ? ["--var", "ALLOW_TEST_BOARDS:1"] : []),
      ...Object.entries(options.vars ?? {}).flatMap(([key, value]) => [
        "--var",
        `${key}:${value}`,
      ]),
    ],
    {
      cwd: SYNC_DIR,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      // On Linux and macOS its own process group, so that stopping it also
      // stops workerd. Windows uses taskkill /T for that.
      detached: process.platform !== "win32",
    },
  );
  let log = "";
  child.stdout.on("data", (chunk) => (log += String(chunk)));
  child.stderr.on("data", (chunk) => (log += String(chunk)));
  const output = () => redact(log, options.secret);

  const server: SyncServer = {
    host,
    output,
    printedSecret: () => options.secret !== undefined && output() !== log,
    async stop() {
      if (child.exitCode === null && child.pid !== undefined) {
        try {
          if (process.platform === "win32") {
            execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
              stdio: "ignore",
            });
          } else {
            process.kill(-child.pid, "SIGKILL");
          }
        } catch {
          // Already gone.
        }
      }
      // Stopping wrangler alone can leave workerd serving the port.
      await waitUntil(
        async () => !(await isUp(host)),
        20_000,
        "the server to stop",
      );
    },
  };

  try {
    await waitUntil(
      async () => {
        if (child.exitCode !== null) {
          throw new Error(`wrangler dev exited early:\n${output()}`);
        }
        return isUp(host);
      },
      90_000,
      "the sync server to start",
    );
  } catch (error) {
    await server.stop();
    throw error;
  }
  return server;
}

async function isUp(host: string): Promise<boolean> {
  try {
    const response = await fetch(`http://${host}/health`, {
      signal: AbortSignal.timeout(2_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function waitUntil(
  check: () => Promise<boolean> | boolean,
  ms: number,
  what: string,
): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline)
      throw new Error(`Timed out waiting for ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** A WebSocket that says it comes from the test page, as a browser would. */
function webSocketFrom(origin: string): typeof WebSocket {
  return class extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, { protocols, headers: { origin } } as unknown as string[]);
    }
  };
}

export interface BoardClient {
  readonly doc: Y.Doc;
  readonly provider: YProvider;
  cardTitles(): string[];
  close(): void;
}

/**
 * Joins a board the way the browser does, with a document of its own that
 * starts empty and a fresh ticket for every connection, and waits until it
 * has synced with the server. An editor unless `claims` says otherwise.
 */
export async function openBoard(
  host: string,
  room: string,
  claims: Partial<TicketClaims> = {},
): Promise<BoardClient> {
  const doc = new Y.Doc();
  const provider = new YProvider(host, room, doc, {
    party: "board",
    connect: true,
    params: async () => ({ ticket: await ticketFor(room, claims) }),
    WebSocketPolyfill: webSocketFrom(TEST_ORIGIN),
  });
  try {
    await waitUntil(() => provider.synced, 30_000, `board ${room} to sync`);
  } catch (error) {
    provider.destroy();
    throw error;
  }
  return {
    doc,
    provider,
    cardTitles: () => titlesIn(doc),
    close: () => provider.destroy(),
  };
}

export function titlesIn(doc: Y.Doc): string[] {
  return Object.values(readBoardState(doc).cards).map((card) => card.title);
}

/** The titles of the cards in a stored snapshot. */
export function titlesInSnapshot(snapshot: Uint8Array): string[] {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, snapshot);
  return titlesIn(doc);
}

export interface RawSocket {
  readonly socket: WebSocket;
  /** Every binary message received so far. */
  readonly received: Uint8Array[];
  /** Settles once the connection is open. */
  readonly opened: Promise<void>;
  /** How the connection ended, once it has. */
  readonly closed: Promise<{ code: number; reason: string }>;
}

/**
 * Opens a plain WebSocket to a room, with no Yjs provider behind it: it
 * sends only what the test makes it send. An editor's ticket from the test
 * page unless told otherwise; `ticket: null` sends none.
 */
export async function openRaw(
  host: string,
  room: string,
  options: { ticket?: string | null; origin?: string } = {},
): Promise<RawSocket> {
  const ticket =
    options.ticket === undefined ? await ticketFor(room) : options.ticket;
  const url = new URL(`ws://${host}/parties/board/${room}`);
  if (ticket !== null) url.searchParams.set("ticket", ticket);
  const OriginSocket = webSocketFrom(options.origin ?? TEST_ORIGIN);
  const socket = new OriginSocket(url);
  socket.binaryType = "arraybuffer";
  const received: Uint8Array[] = [];
  socket.addEventListener("message", (event) => {
    if (event.data instanceof ArrayBuffer) {
      received.push(new Uint8Array(event.data));
    }
  });
  const opened = new Promise<void>((resolve) => {
    socket.addEventListener("open", () => resolve());
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    socket.addEventListener("close", (event) =>
      resolve({ code: event.code, reason: event.reason }),
    );
  });
  return { socket, received, opened, closed };
}

/**
 * Opens a raw WebSocket to a room and reports how it ended: the close code
 * and reason, and how many messages arrived before it closed.
 */
export async function connectRaw(
  host: string,
  room: string,
): Promise<{ code: number; reason: string; messages: number }> {
  const raw = await openRaw(host, room);
  const timer = setTimeout(() => raw.socket.close(), 30_000);
  const ended = await raw.closed;
  clearTimeout(timer);
  return { ...ended, messages: raw.received.length };
}

/**
 * The HTTP status the server answers a WebSocket handshake with: 101 when
 * it lets the connection through, or the status it refused it with.
 */
export function handshakeStatus(
  host: string,
  room: string,
  options: { ticket?: string; origin?: string | null } = {},
): Promise<number> {
  const [hostname, port] = host.split(":");
  const path = `/parties/board/${room}${
    options.ticket === undefined
      ? ""
      : `?ticket=${encodeURIComponent(options.ticket)}`
  }`;
  const headers: Record<string, string> = {
    connection: "Upgrade",
    upgrade: "websocket",
    "sec-websocket-version": "13",
    "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
  };
  const origin = options.origin === undefined ? TEST_ORIGIN : options.origin;
  if (origin !== null) headers.origin = origin;

  return new Promise((resolve, reject) => {
    const sent = httpRequest({ hostname, port: Number(port), path, headers });
    sent.on("upgrade", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode ?? 0);
    });
    sent.on("response", (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    sent.on("error", reject);
    sent.end();
  });
}
