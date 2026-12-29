"use client";

import Icon from "../ui/Icon";
import { googlePostView } from "../../lib/posting/googlePostView";
import { toIso } from "../../lib/posting/lineup";
import type { Action, Draft } from "../approval/PostCard";

// Past lives inside Schedule, not in its own tab (#330). Posted (owner-reported
// shared or automatically published) and skipped drafts are newest first. A
// skipped post keeps the existing draftMutation-backed route through `run`; no
// new lifecycle rule is invented here.
export function isPast(draft: Draft): boolean {
  return ["shared", "published", "archived"].includes(draft.status);
}

function postedAt(draft: Draft): string {
  return draft.shared_at ?? draft.posting_sent_at ?? draft.scheduled_for ?? draft.created_at;
}

export function newestFirst(a: Draft, b: Draft): number {
  return (toIso(postedAt(b)) ?? "").localeCompare(toIso(postedAt(a)) ?? "") || b.id - a.id;
}

function formatDay(value: string | null | undefined): string {
  const iso = value ? toIso(value) : null;
  if (!iso) return "";
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

export default function PastPosts({ drafts, run, busy }: { drafts: Draft[]; run: Action; busy: boolean }) {
  const rows = drafts.filter(isPast).sort(newestFirst);

  return (
    <section className="pl-panel pl-past" aria-labelledby="past-h">
      <h2 id="past-h" className="pl-h2">Past posts <span className="pl-section-count">· {rows.length}</span></h2>
      {rows.length ? (
        <ul className="pl-past-list">
          {rows.map(draft => {
            const skipped = draft.status === "archived";
            // #312: a Google post can settle after the card has moved here.
            const google = googlePostView(draft);
            const settle = (outcome: "posted" | "not_posted") => void run("/api/drafts/google-post", draft, { outcome });
            return (
              <li key={draft.id} className="pl-past-row">
                {draft.image_path ? (
                  <img className="pl-past-thumb" src={draft.image_path} alt="" />
                ) : (
                  <div className="pl-past-thumb pl-past-placeholder" aria-hidden="true"><Icon name="week" size={20} /></div>
                )}
                <div className="pl-past-body">
                  <p className="pl-past-quote">“{draft.quote_text}”</p>
                  <p className="pl-small pl-muted">{formatDay(postedAt(draft))}{draft.author_name ? ` · ${draft.author_name}` : ""}</p>
                  {google ? <p className="pl-small" role="status">{google.headline}{google.link ? <> · <a href={google.link} target="_blank" rel="noreferrer">See it on Google</a></> : null}</p> : null}
                  {google?.actions.length ? (
                    <div className="pl-card-actions">
                      <button type="button" className="pl-btn" disabled={busy} onClick={() => settle("posted")}>It’s on Google</button>
                      <button type="button" className="pl-btn" disabled={busy} onClick={() => settle("not_posted")}>It’s not there</button>
                    </div>
                  ) : null}
                </div>
                <span className={`pl-badge ${skipped ? "pl-badge-archived" : "pl-badge-approved"}`}>
                  {skipped ? "Skipped" : draft.status === "published" ? "Published" : "Posted"}
                </span>
                {skipped ? (
                  <button type="button" className="pl-btn" disabled={busy}
                    onClick={() => void run("/api/drafts/status", draft, { status: "draft" })}>
                    <Icon name="undo" size={16} />Bring it back
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="pl-muted">Nothing posted or skipped yet. Approved posts show up here once you share them.</p>
      )}
    </section>
  );
}
