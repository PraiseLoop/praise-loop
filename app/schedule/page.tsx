"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "../apiFetch";
import { useBusiness } from "../AppShell";
import PostingBanner from "../ui/PostingBanner";
import PostCard, { stageOf, type Action, type Draft } from "../approval/PostCard";
import PastPosts from "./PastPosts";
import PostingSlots from "./PostingSlots";

type View = "upcoming" | "past";
const conflict = "This post changed somewhere else. We loaded the latest version — try again.";

export default function SchedulePage() {
  const { business, status } = useBusiness();
  const businessId = business?.id;
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [view, setView] = useState<View>("upcoming");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  const load = useCallback(async (id: number | string, isCurrent: () => boolean = () => true) => {
    const response = await apiFetch(`/api/drafts?businessId=${id}`);
    if (!response.ok || !isCurrent()) return;
    setDrafts((await response.json()).drafts ?? []);
  }, []);
  useEffect(() => {
    setDrafts([]);
    if (!businessId) return;
    let current = true;
    void load(businessId, () => current);
    // The worker moves posts along on its own, so keep the statuses fresh.
    const timer = setInterval(() => void load(businessId, () => current), 5000);
    return () => { current = false; clearInterval(timer); };
  }, [businessId, load]);

  // ?view=past makes the Past view linkable; Upcoming stays the default. The
  // native history API is integrated with the router, so Back works too.
  useEffect(() => {
    const sync = () => setView(new URLSearchParams(window.location.search).get("view") === "past" ? "past" : "upcoming");
    sync();
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);

  function switchView(next: View) {
    setView(next);
    const url = new URL(window.location.href);
    if (next === "past") url.searchParams.set("view", "past");
    else url.searchParams.delete("view");
    window.history.pushState(null, "", url);
  }

  const run: Action = useCallback(async (path, draft, extra = {}) => {
    setBusy(true);
    try {
      const response = await apiFetch(path, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ draftPostId: draft.id, version: draft.version, ...extra })
      });
      const data = await response.json();
      const done: Record<string, string> = {
        "/api/posting-slots/cancel": "Cancelled. It’s back in Approved.",
        "/api/posting-slots/resolve": "Thanks — noted.",
          "/api/drafts/google-post": "Thanks — noted."
      };
      setMessage(response.ok
        ? (path === "/api/drafts/status" && extra.status === "draft" ? "Back in your approval queue" : done[path] ?? data.message ?? "Saved")
        : (data.error === "Draft changed; refresh and retry" ? conflict : data.error ?? "That didn’t work — try again"));
      return { ok: response.ok, status: response.status, data };
    } catch {
      setMessage("Connection problem — check your internet and try again");
      return { ok: false, status: 0, data: {} };
    } finally {
      if (businessId) await load(businessId);
      setBusy(false);
    }
  }, [businessId, load]);

  if (status === "loading") return <p className="pl-muted" role="status">Loading your schedule…</p>;
  if (!business) return <div className="pl-empty"><h2>Set up your business first</h2><Link href="/onboarding" className="pl-btn pl-btn-primary">Get started</Link></div>;

  const scheduled = drafts.filter(draft => stageOf(draft) === "scheduled");

  return (
    <>
      <header className="pl-header">
        <div className="pl-header-text">
          <h1 className="pl-title">Schedule</h1>
          <p className="pl-lede">Approved posts fill your next open times. Times are in {business.timezone}.</p>
        </div>
      </header>

      <div className="pl-view-switch" role="tablist" aria-label="Schedule view">
        {(["upcoming", "past"] as const).map(item => (
          <button key={item} id={`schedule-tab-${item}`} type="button" role="tab"
            aria-selected={view === item} aria-controls={`schedule-view-${item}`}
            className={`pl-btn pl-view-tab${view === item ? " pl-view-tab-active" : ""}`}
            onClick={() => switchView(item)}>
            {item === "upcoming" ? "Upcoming" : "Past"}
          </button>
        ))}
      </div>

      <p role="status" className="pl-toast">{message}</p>

      {view === "past" ? (
        <div id="schedule-view-past" role="tabpanel" aria-labelledby="schedule-tab-past">
          <PastPosts drafts={drafts} run={run} busy={busy} />
        </div>
      ) : (
        <div id="schedule-view-upcoming" role="tabpanel" aria-labelledby="schedule-tab-upcoming" className="pl-sections">
          <PostingBanner key={business.id} businessId={business.id} />
          <PostingSlots key={business.id} businessId={business.id} approved={drafts.filter(d => d.status === "approved")} drafts={drafts} onAssigned={() => void load(business.id)} />
          {scheduled.length ? (
            <section aria-labelledby="schedule-scheduled-h" className="pl-section">
              <div className="pl-section-head">
                <h2 id="schedule-scheduled-h" className="pl-h2">Scheduled <span className="pl-section-count">· {scheduled.length}</span></h2>
              </div>
              <div className="pl-grid">{scheduled.map(draft => <PostCard key={draft.id} draft={draft} run={run} busy={busy} />)}</div>
            </section>
          ) : null}
        </div>
      )}
    </>
  );
}
