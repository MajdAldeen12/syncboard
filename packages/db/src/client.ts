import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

export type Db = PostgresJsDatabase<typeof schema>;

export interface Database {
  readonly db: Db;
  /** Closes the connection, waiting at most a moment for queries in flight. */
  close(): Promise<void>;
  /** Drops the connection at once, for a query that has taken too long. */
  destroy(): Promise<void>;
}

export interface ConnectOptions {
  /**
   * Encrypt the connection (without checking the certificate, which
   * Supabase signs with its own authority). Node can; a Cloudflare Worker
   * cannot, because its TLS trusts public authorities only and takes no
   * other. See docs/decisions/0007-supabase-persistence.md.
   */
  readonly tls: boolean;
  /** Seconds to wait for the connection to open. */
  readonly connectTimeoutSeconds?: number;
}

/**
 * One connection to Postgres through Supabase's transaction pooler.
 * Prepared statements are off, because the pooler hands each transaction to
 * whichever server connection is free.
 */
export function connectDatabase(
  url: string,
  options: ConnectOptions,
): Database {
  const client = postgres(url, {
    prepare: false,
    max: 1,
    ssl: options.tls ? "require" : false,
    connect_timeout: options.connectTimeoutSeconds ?? 10,
    idle_timeout: 20,
    // postgres.js otherwise asks for the array types when it connects: one
    // more round trip per connection, and no column here is an array.
    fetch_types: false,
    onnotice: () => {},
  });
  return {
    db: drizzle({ client, schema }),
    close: () => client.end({ timeout: 2 }),
    destroy: () => client.end({ timeout: 0 }),
  };
}
