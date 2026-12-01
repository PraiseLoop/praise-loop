"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { apiFetch } from "../apiFetch";
import { useBusiness } from "../AppShell";
import type { Results } from "../../lib/services/results";

type Loaded = { businessId: number | string; results: Results };

// This Week answers "what needs me now"; the numbers get one line, not a card
// (#330). The figures come from the same owner-scoped /api/results data as the
// Results page, and Google is omitted entirely when it is not connected.
export default function ResultsLine() {
  const { business } = useBusiness();
  const businessId = business?.id;
  const [loaded, setLoaded] = useState<Loaded | null>(null);

  useEffect(() => {
    setLoaded(null);
    if (!businessId) return;
    let active = true;
    void (async () => {
      try {
        const response = await apiFetch(`/api/results?businessId=${businessId}&period=this_month`);
        if (!active || !response.ok) return;
        const results = (await response.json()) as Results;
        if (active) setLoaded({ businessId, results });
      } catch {
        // A read-only summary: a failed request leaves the line out.
      }
    })();
    return () => { active = false; };
  }, [businessId]);

  if (!loaded || String(loaded.businessId) !== String(businessId)) return null;
  const { posts, reviews, google } = loaded.results;

  return (
    <p className="pl-results-line" data-testid="results-line">
      <span>This month: {posts.posted.toLocaleString()} posted · {reviews.new.toLocaleString()} new reviews</span>
      {google ? <span data-testid="results-line-google"> · {google.views.toLocaleString()} views on Google</span> : null}
      <span className="pl-results-line-link"> <Link href="/results">See results →</Link></span>
    </p>
  );
}
