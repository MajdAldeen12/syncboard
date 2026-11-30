# 0008: Sync tickets and the sync server's door

- **Date:** 2026-11-30
- **Status:** accepted
- **Milestone:** M5, stage 1

M5 is built in four stages, each its own pull request (the owner's choice): (1) tickets, the origin allowlist, read-only viewers and guest tickets for the demo; (2) sign-in, profiles, the dashboard and creating boards; (3) members, share links, removing people and deleting boards; (4) demo caps and the demo reset. This record covers stage 1.

## Questions

1. How do the two halves of the ticket key travel, and where do they live?
2. How does the Worker tell the board's room what a ticket said?
3. What may a viewer do, and who decides the name others see?
4. How is "a connection lasts at most 30 minutes" enforced on a room that hibernates?
5. Who are guests now that the server signs tickets?
6. What does the browser do before and between connections?
7. How do the tests get keys without touching a developer's own?

## 1. The key pair

Ed25519, `EdDSA` in JOSE terms, signed and checked with `jose` 6.2.18 in `packages/core/src/ticket` (WebCrypto only, so the same code runs in Node, the browser and workerd). The settings hold base64 of the standard binary forms, one line each: `SYNC_TICKET_PRIVATE_KEY` (PKCS #8) in `apps/web/.env.local`, `SYNC_TICKET_PUBLIC_KEY` (SPKI) in `apps/sync/.dev.vars`. The core module wraps them in PEM armour itself. `importSigningKey` derives the public half from the private key, so the web app can check its own guest cookies without a second setting. Import errors name the setting and never its value.

`node scripts/ticket-keys.mjs` makes a pair and writes both files without printing either key, keeping every other line and the files' line endings; `--check` reports "set / not set / match", `--replace` rotates. It was run on the owner's machine on 2026-11-30 with the owner's agreement.

Not chosen: a JWK (JSON in an `.env` line needs quoting), PEM (multi-line), an HMAC secret (the sync server would then hold a key that can mint tickets; the plan wants it to hold only a public key).

## 2. From the Worker to the room

`routePartykitRequest`'s `onBeforeConnect` (in `apps/sync/src/index.ts`, rules in `access.ts`) checks, before the room is looked up:

1. `Origin` is in `ALLOWED_ORIGINS` (comma-separated; `wrangler.jsonc` defaults to where `pnpm dev` serves the web app). A request with no `Origin` is refused too: a browser always sends one, and nothing else needs to connect. The origin is checked before the ticket, so a page elsewhere learns nothing about tickets. 403.
2. The server has a usable public key. Otherwise 503 for everyone, logged once by setting name.
3. The `ticket` query parameter verifies: signature, issuer, audience (`syncboard-sync`), not expired and not issued in the future (5 s allowance for clocks), lasting no more than 60 s, claims of the right shape. 401 otherwise.
4. The ticket's `board` equals the room name. 403 otherwise.

Refusing here costs nothing on the Durable Object side: a forged or stale ticket never wakes a room. The browser sees a failed handshake (close 1006) and its provider retries with a fresh ticket.

On success the Worker passes on a copy of the request with the ticket removed from the URL (partyserver keeps the URL with the connection) and the checked claims as JSON in `x-syncboard-access`, set with `headers.set`, which replaces anything a client sent under that name. The room reads the header in `onConnect`, checks it again with the same parser, and stores `{ userId, role, name, color, generation }` and the opening time in the WebSocket's attachment, beside presence (attachments survive hibernation, decision 0002). A connection that arrives without the header did not come through the Worker and is closed with 4401.

Not chosen: verifying the ticket again inside the room (the room is only reachable through the Worker, and the header is the Worker's own); accepting the socket and closing it with a code (it would wake the room for every bad ticket).

## 3. Viewers and names

`isReadOnly(connection)` is true for viewers and for connections with no access recorded, as well as while the room refuses its board. y-partyserver then drops their sync step 2 and updates. Viewers still receive the document and send presence: the room's own presence relay never asks `isReadOnly`.

Presence is stamped: before a state is remembered or relayed, the room replaces its `user` with `{ id, name, color }` from the ticket (`stampUser` in `presence-relay.ts`). A client still says where its pointer is, but cannot pass itself off as someone else. This settles the M4 open item "should the server stamp the name and colour from the ticket": yes, since the ticket carries them precisely for that.

Tested end to end in `apps/sync/integration/access.test.ts`: a raw WebSocket with a viewer ticket sends a card as both a Yjs update and a sync step 2; the same messages from an editor's raw socket do arrive (so the messages are right), the viewer's do not, nor does a client joining later get them, and the viewer stays connected. A viewer's presence arrives under the ticket's name although the viewer's browser claimed another.

## 4. Thirty minutes

A ticket is checked once, when the connection opens. The room closes a connection that has been open 30 minutes (`MAX_CONNECTION_MS`) with close code 4401 (`SYNC_CLOSE_CODES.ticketRequired`), which the browser treats as an ordinary disconnect: the provider reconnects at once with a fresh ticket. So a changed role or a removed member takes effect within 30 minutes even if nobody tells the room (stage 3 adds the signed request that tells it at once).

How: the sender's age is checked on every message, and every connection's age at most once a minute (on connect and on any message). No alarm. A connection on a board where nobody sends anything receives nothing either, so leaving it open longer changes nothing; it is closed as soon as anyone sends anything. The room's single alarm stays the Supabase retry's (decision 0007).

To see it in a test without waiting 30 minutes, a server with test boards switched on may be given `TEST_CONNECTION_LIMIT_MS` (and then sweeps at half that interval). Without `ALLOW_TEST_BOARDS=1` the setting is ignored; a unit test checks that.

## 5. Guests

The web app makes guests now, not the browser. `POST /api/demo/ticket` calls `requireBoardAccess(board, "board:read")`, which for the demo board (and `test-*` boards in the browser tests' build) gives the role `editor` and the guest from the `syncboard_guest` cookie, made up on the first visit (`createGuest` with the system's secure random generator, id `guest-<24 hex>`). The cookie is a JWT signed with the ticket key, audience `syncboard-guest`, so it cannot be edited into another guest or a chosen name, and neither token can stand in for the other. It is httpOnly, SameSite Lax, Secure behind HTTPS (`x-forwarded-proto`), and signed again on every request with a 400-day lifetime (the longest browsers keep a cookie). The browser's own `localStorage` guest (`guest-identity.ts`) is gone.

`requireBoardAccess` exists from this stage on, so the rule "every server action and route handler calls it first" holds already; a role that may not perform the action gets the same `BoardNotFoundError` (404) as a board that does not exist.

## 6. The browser

`session.connect(host, grants)` takes a function that asks the web app for a grant: `{ ticket, generation, role, user }` (`parseTicketGrant` in core checks it). The provider's `params` is a function, so every connection, the first and each reconnect, asks for a ticket; one ticket is reused for 30 s, so a sync server that is away does not cause a web request every few seconds.

The browser remembers the last grant's generation and person per board in `localStorage` (`syncboard:access:<board>`), so a return visit opens this device's copy at once, offline included, before the web app answers. A first visit waits for the grant: the IndexedDB copy is keyed by generation (`syncboard:board:<id>:<gen>`), and the constant `DOC_GENERATION` is gone. The web app answers generation 1 for the demo board until the reset in stage 4 reads it from `boards.doc_generation`. If a grant names another person than the one shown (the cookie was cleared), presence is attached again as the new one.

A 403 or 404 from the web app is a refusal: the board is shown as not found and nothing more is tried. Any other failure (network, 500) is retried with backoff up to 10 s, and the board stays open from the device's copy.

## 7. Test keys

- **Browser tests:** `playwright.config.ts` makes a key pair for the run with `node:crypto`. The web server gets the private half in its environment, which wins over `.env.local`; `wrangler dev` gets the public half and `ALLOWED_ORIGINS` (the test origin) with `--var`, which wins over the settings file. `--env-file without-database.vars` still keeps `.dev.vars` and its database away.
- **Integration tests:** the helpers make a key pair per run, start each server with `--var` for the public key and the test origin (`http://127.0.0.1:3999`), and sign their own tickets. Node's WebSocket sends the `Origin` header the test sets.
- A developer's own keys are never used by a test. The restore test, which reads `.dev.vars` for the database, showed that `--var` overrides the key in that file.

Test boards gained `test-missing-*`: a ticket can be had for it (the web app hands out guest tickets for `test-*`), but the room has no seed, so a browser test can still reach a board that does not exist.

## Breaking the rules

Each rule was broken on purpose and its test failed (break script `m5s1-break-rules.cjs` in the shared session-notes folder): the board check, the expiry, the longest lifetime, the audience (a guest token taken as a ticket), the role check, an unsigned guest cookie, the grant's role check (core unit tests); the origin check, a client's claims header kept, the ticket left in the URL, the test limit honoured in production, `test-missing-*` seeded (sync unit tests); and, against a real `wrangler dev`, the board and origin checks again, viewers allowed to write, presence not stamped, and no 30-minute limit (integration test). In the browser: a tampered guest cookie accepted, a page on another origin let in, a missing board seeded, a refused ticket retried for ever, and no remembered access for an offline return visit.
