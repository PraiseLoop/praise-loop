// Pure wording for the "is posting set up?" banner on the web approval and schedule
// pages (#205) and the connected-state rule for direct Meta publishing (#234).
// No fetch and no DOM: the banner renders this and the tests exercise it directly.
import { META_CREATE_TASKS } from "../integrations/metaPublishing";
import { selectPostingProvider, type PostingProvider } from "../services/postingGate";

export type PostingGate = "off" | "draft" | "live";
export type SetupState = "off" | "unavailable" | "not_connected" | "needs_reconnect" | "no_channel" | "page_cannot_publish" | "ready";

export type PostingSetup = {
  state: SetupState;
  mode: PostingGate;
  /** Which provider the worker will use, or null when the business has no target yet. */
  provider: PostingProvider | null;
  channelName: string | null;
  channelService: string | null;
};

export type SetupBanner = {
  tone: "info" | "warn";
  headline: string;
  detail: string;
  link: { href: string; label: string } | null;
};

export type SetupMetaInput = {
  /** No app credentials on this deployment: posting must not offer a connection. */
  configured: boolean;
  connection: "active" | "needs_reconnect" | null;
  target: { target: "instagram" | "facebook"; pageStatus: "active" | "needs_reconnect"; tasks: string[] } | null;
};

const CONNECTIONS = "/connections";

function metaCanPublish(tasks: string[]): boolean {
  return tasks.some(task => META_CREATE_TASKS.has(task));
}

/**
 * Decides the state from facts the server already has. The provider choice is the
 * same `selectPostingProvider` rule the worker uses, so the banner can never
 * disagree with who would receive the post. Order matters: the most actionable
 * problem wins, and an unconfigured deployment never asks the owner to connect.
 */
export function setupState(input: { mode: PostingGate; meta: SetupMetaInput }): SetupState {
  if (input.mode === "off") return "off";
  if (!input.meta.configured) return "unavailable";
  const provider = selectPostingProvider({ metaTarget: !!input.meta.target });

  if (provider === "meta") {
    if (!input.meta.connection) return "not_connected";
    if (input.meta.connection !== "active" || input.meta.target?.pageStatus !== "active") return "needs_reconnect";
    if (!metaCanPublish(input.meta.target.tasks)) return "page_cannot_publish";
    return "ready";
  }

  // A flagged connection is actionable even before a target exists; a working
  // connection without a target is still "connected", so ask for the target
  // instead of claiming nothing is connected.
  if (input.meta.connection === "needs_reconnect") return "needs_reconnect";
  if (input.meta.connection) return "no_channel";
  return "not_connected";
}

/** The banner to show, or null when posting is live and nothing needs the owner's attention. */
export function setupBanner(setup: PostingSetup): SetupBanner | null {
  switch (setup.state) {
    // The posting gate is an operator setting the owner cannot change, so "off" reads
    // the same as an unconfigured deployment: say how to post today, promise nothing.
    case "off":
    case "unavailable":
      return { tone: "info", headline: "Automatic posting isn’t available yet.", detail: "Post your approved drafts yourself with Post on each card: on a phone it opens the share sheet, on a computer it saves the image and copies the caption. Nothing is posted for you.", link: null };
    case "not_connected":
      return { tone: "warn", headline: "Posting isn’t connected yet.", detail: "Approved posts are lined up in your schedule, but nothing goes live until you connect Instagram or Facebook and choose where to post.", link: { href: CONNECTIONS, label: "Connect Instagram or Facebook" } };
    case "needs_reconnect":
      return { tone: "warn", headline: "Instagram or Facebook needs to be reconnected.", detail: "Lined-up posts are held until you reconnect.", link: { href: CONNECTIONS, label: "Reconnect Instagram or Facebook" } };
    case "no_channel":
      return { tone: "warn", headline: "Choose where this business posts.", detail: "A posting connection is ready, but no target is chosen for this business, so nothing can be sent.", link: { href: CONNECTIONS, label: "Choose a target" } };
    case "page_cannot_publish":
      return { tone: "warn", headline: "This Facebook Page can’t publish.", detail: "The Page doesn’t give PraiseLoop permission to publish. Reconnect and choose another Page.", link: { href: CONNECTIONS, label: "Change target" } };
    case "ready":
      if (setup.mode === "draft") {
        const where = setup.channelName ? ` for ${setup.channelName}` : "";
        return { tone: "info", headline: "Test mode: nothing is published.", detail: `Automatic posting to Instagram or Facebook is in test mode, so lined-up posts${where} are not sent.`, link: { href: CONNECTIONS, label: "Connections" } };
      }
      return null;
  }
}
