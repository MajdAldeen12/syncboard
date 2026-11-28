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
import { readBoardState } from "@syncboard/core/board-doc";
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
}): Promise<SyncServer> {
  const host = `127.0.0.1:${options.port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    WRANGLER_SEND_METRICS: "false",
  };
  delete env.DATABASE_URL;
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

export interface BoardClient {
  readonly doc: Y.Doc;
  cardTitles(): string[];
  close(): void;
}

/**
 * Joins a board the way the browser does, with a document of its own that
 * starts empty, and waits until it has synced with the server.
 */
export async function openBoard(
  host: string,
  room: string,
): Promise<BoardClient> {
  const doc = new Y.Doc();
  const provider = new YProvider(host, room, doc, {
    party: "board",
    connect: true,
  });
  try {
    await waitUntil(() => provider.synced, 30_000, `board ${room} to sync`);
  } catch (error) {
    provider.destroy();
    throw error;
  }
  return {
    doc,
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

/**
 * Opens a raw WebSocket to a room and reports how it ended: the close code
 * and reason, and how many messages arrived before it closed.
 */
export function connectRaw(
  host: string,
  room: string,
): Promise<{ code: number; reason: string; messages: number }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://${host}/parties/board/${room}`);
    let messages = 0;
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error(`The room ${room} did not close the connection.`));
    }, 30_000);
    socket.addEventListener("message", () => messages++);
    socket.addEventListener("close", (event) => {
      clearTimeout(timer);
      resolve({ code: event.code, reason: event.reason, messages });
    });
  });
}
