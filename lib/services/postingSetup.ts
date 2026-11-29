import { query } from "../db";
import { setupState, type PostingGate, type PostingSetup } from "../posting/postingSetup";
import { metaConfigured } from "./metaConnection";
import { postingMode } from "./postingGate";
import { selectPostingProvider, type PostingProvider } from "./postingGate";

/**
 * What the owner needs to know about posting for one business (#205, #234): is posting
 * on, is Instagram/Facebook connected, and is a usable target chosen. Database only:
 * it never calls a provider, so the pages can ask on every load. The caller has
 * already checked the business is theirs. When the Meta app is not configured the
 * banner says automatic posting is unavailable rather than asking for a connection.
 */
export async function getPostingSetup(ownerId: string, businessId: number, mode: PostingGate = postingMode(), env = process.env): Promise<PostingSetup> {
  const configured = metaConfigured(env);
  const connection = await query<{ status: "active" | "needs_reconnect" }>("SELECT status FROM meta_connections WHERE owner_id=$1", [ownerId]);
  const meta = await query<{
    target: "instagram" | "facebook";
    page_name: string;
    page_status: "active" | "needs_reconnect";
    tasks: string[] | null;
    connection_status: "active" | "needs_reconnect";
  }>(
    `SELECT t.target, p.name AS page_name, p.status AS page_status, p.tasks, c.status AS connection_status
     FROM business_meta_targets t
     JOIN meta_pages p ON p.id=t.meta_page_id
     JOIN meta_connections c ON c.id=p.connection_id
     WHERE t.business_id=$1 AND c.owner_id=$2`,
    [businessId, ownerId]
  );
  const metaRow = meta.rows[0];
  const provider: PostingProvider | null = selectPostingProvider({ metaTarget: !!metaRow });
  const state = setupState({
    mode,
    meta: {
      configured,
      connection: connection.rows[0]?.status ?? null,
      target: metaRow ? { target: metaRow.target, pageStatus: metaRow.page_status, tasks: metaRow.tasks ?? [] } : null
    }
  });
  return {
    state,
    mode,
    provider,
    channelName: provider === "meta" ? metaRow?.page_name ?? null : null,
    channelService: provider === "meta" ? metaRow?.target ?? null : null
  };
}
