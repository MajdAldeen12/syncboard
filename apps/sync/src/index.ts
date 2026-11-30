import type { VerifyingKey } from "@syncboard/core/ticket";
import { routePartykitRequest } from "partyserver";
import { admit, parseAllowedOrigins, verifyingKeyFrom } from "./access";

export { BoardRoom } from "./board-room";

let reportedMissingKey = false;

/**
 * The public key that checks tickets, or null if the server has none it can
 * use. Then every connection is refused; the problem is logged once, by
 * setting name only.
 */
async function ticketKey(env: Env): Promise<VerifyingKey | null> {
  try {
    return await verifyingKeyFrom(env.SYNC_TICKET_PUBLIC_KEY);
  } catch (error) {
    if (!reportedMissingKey) {
      reportedMissingKey = true;
      console.error(
        `Refusing every connection: ${error instanceof Error ? error.message : "no ticket key."}`,
      );
    }
    return null;
  }
}

export default {
  async fetch(request, env) {
    // For "is the server up" checks, without waking any board.
    if (new URL(request.url).pathname === "/health") {
      return new Response("ok");
    }

    const response = await routePartykitRequest(request, env, {
      // Checked here, before the board's room is woken or even looked up.
      onBeforeConnect: async (connecting, lobby) =>
        admit(connecting, {
          board: lobby.name,
          allowedOrigins: parseAllowedOrigins(env.ALLOWED_ORIGINS),
          verifying: await ticketKey(env),
        }),
      // Rooms answer WebSockets only.
      onBeforeRequest: () => new Response("Not found", { status: 404 }),
    });
    return response ?? new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
