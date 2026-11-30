import { BoardNotFoundError, requireBoardAccess } from "@/server/board-access";
import { grantFor } from "@/server/sync-ticket";
import { DEMO_BOARD_ID } from "@/lib/sync-config";

const NO_STORE = { "cache-control": "no-store" };

/** The board asked for: `{ "board": "..." }`, or the demo board. */
async function requestedBoard(request: Request): Promise<string> {
  try {
    const body: unknown = await request.json();
    const board = (body as { board?: unknown } | null)?.board;
    return typeof board === "string" ? board : DEMO_BOARD_ID;
  } catch {
    return DEMO_BOARD_ID;
  }
}

/**
 * A sync ticket for a guest on the demo board (or on a test board, in the
 * browser tests' build). Asked for before every connection to the sync
 * server; the guest is the one in this browser's cookie, made up on the
 * first visit.
 */
export async function POST(request: Request): Promise<Response> {
  const board = await requestedBoard(request);
  try {
    const access = await requireBoardAccess(board, "board:read");
    return Response.json(await grantFor(access), { headers: NO_STORE });
  } catch (error) {
    if (error instanceof BoardNotFoundError) {
      return Response.json(
        { error: "not-found" },
        { status: 404, headers: NO_STORE },
      );
    }
    throw error;
  }
}
