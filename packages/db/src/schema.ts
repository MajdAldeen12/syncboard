import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  customType,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { authUsers } from "drizzle-orm/supabase";

/**
 * Postgres `bytea`, read and written as a plain Uint8Array. The driver hands
 * back a Node Buffer; it is copied into a Uint8Array so that callers never
 * see the difference.
 */
const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({
  dataType: () => "bytea",
  fromDriver: (value) => new Uint8Array(value),
});

export const boardRole = pgEnum("board_role", ["owner", "editor", "viewer"]);

const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

// Every table has row-level security switched on and no policies. The app
// and the sync server connect as a role that bypasses it; the policies'
// absence stops Supabase's public Data API key from reading anything.
// Who may do what is decided in packages/core/src/permissions.

export const profiles = pgTable("profiles", {
  id: uuid("id")
    .primaryKey()
    .references(() => authUsers.id, { onDelete: "cascade" }),
  displayName: text("display_name").notNull(),
  avatarUrl: text("avatar_url"),
  /** Presence colour, `#rrggbb`. */
  color: text("color").notNull(),
  createdAt: createdAt(),
}).enableRLS();

export const boards = pgTable("boards", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** Mirror of the document's `meta.title`, for lists of boards. */
  title: text("title").notNull(),
  createdBy: uuid("created_by").references(() => profiles.id, {
    onDelete: "set null",
  }),
  isDemo: boolean("is_demo").notNull().default(false),
  /** Which document is current. Bumped to start a board afresh. */
  docGeneration: integer("doc_generation").notNull().default(1),
  createdAt: createdAt(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
}).enableRLS();

export const shareLinks = pgTable(
  "share_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    boardId: uuid("board_id")
      .notNull()
      .references(() => boards.id, { onDelete: "cascade" }),
    /** Editor or viewer only. */
    role: boardRole("role").notNull(),
    /** SHA-256 of the token. The token itself is shown once and not kept. */
    tokenHash: text("token_hash").notNull().unique(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    check("share_links_role_check", sql`${t.role} <> 'owner'`),
    index("share_links_board_idx").on(t.boardId),
  ],
).enableRLS();

export const boardMembers = pgTable(
  "board_members",
  {
    boardId: uuid("board_id")
      .notNull()
      .references(() => boards.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    role: boardRole("role").notNull(),
    viaLinkId: uuid("via_link_id").references(() => shareLinks.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.boardId, t.userId] }),
    index("board_members_user_idx").on(t.userId),
    // Exactly one owner per board.
    uniqueIndex("board_one_owner_idx")
      .on(t.boardId)
      .where(sql`${t.role} = 'owner'`),
  ],
).enableRLS();

/**
 * One row per board: the whole Yjs document as one update
 * (`Y.encodeStateAsUpdate`). Cards and columns live only in here.
 */
export const boardSnapshots = pgTable("board_snapshots", {
  boardId: uuid("board_id")
    .primaryKey()
    .references(() => boards.id, { onDelete: "cascade" }),
  /** The board's `doc_generation` this document belongs to. */
  generation: integer("generation").notNull(),
  state: bytea("state").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
}).enableRLS();
