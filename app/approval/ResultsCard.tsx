"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "../apiFetch";
import { useBusiness } from "../AppShell";
import { RESULTS_PERIODS, RESULTS_PERIOD_LABELS, type ResultsPeriod } from "../../lib/resultsPeriods";
import type { Results } from "../../lib/services/results";

type Loaded = { businessId: number | string; results: Results };

function Stat({ label, value, testId }: { label: string; value: number; testId: string }) {
  return (
    <div className="pl-results-stat">
      <dt className="pl-small pl-muted">{label}</dt>
      <dd data-testid={testId}>{value}</dd>
    </div>
  );
}

// Own data only: no integration, no invented metrics. This sits above the This
// Week sections and stays short enough not to push the posts down on a phone.
export default function ResultsCard() {
  const { business } = useBusiness();
  const businessId = business?.id;
  const [period, setPeriod] = useState<ResultsPeriod>("this_month");
  const [loaded, setLoaded] = useState<Loaded | null>(null);

  useEffect(() => {
    setLoaded(null);
    if (!businessId) return;
    let active = true;
    void (async () => {
      try {
        const response = await apiFetch(`/api/results?businessId=${businessId}&period=${period}`);
        if (!active || !response.ok) return;
        const results = (await response.json()) as Results;
        if (active) setLoaded({ businessId, results });
      } catch {
        // The card is a read-only summary; a failed request leaves it out.
      }
    })();
    return () => { active = false; };
  }, [businessId, period]);

  // Never show numbers from an earlier business or period while the new one loads.
  if (!loaded || String(loaded.businessId) !== String(businessId) || loaded.results.period !== period) return null;
  const { results } = loaded;
  const { posts, reviews } = results;
  const rating = reviews.average === null ? null : `${reviews.trend && reviews.startingAverage !== null ? `${reviews.startingAverage.toFixed(1)} → ` : ""}${reviews.average.toFixed(1)}`;

  return (
    <section className="pl-panel pl-results" aria-labelledby="results-h">
      <div className="pl-results-head">
        <h2 id="results-h" className="pl-h2">Results</h2>
        <div className="pl-results-periods" role="group" aria-label="Results period">
          {RESULTS_PERIODS.map(value => (
            <button key={value} type="button" className={`pl-btn pl-results-period${value === period ? " pl-results-period-active" : ""}`}
              aria-pressed={value === period} onClick={() => setPeriod(value)}>
              {RESULTS_PERIOD_LABELS[value]}
            </button>
          ))}
        </div>
      </div>
      {results.empty ? (
        <p className="pl-results-empty pl-muted">Your results will show up here once you post</p>
      ) : (
        <>
          <dl className="pl-results-grid">
            <Stat label="Posts made" value={posts.made} testId="results-posts-made" />
            <Stat label="Approved" value={posts.approved} testId="results-posts-approved" />
            <Stat label="Posted" value={posts.posted} testId="results-posts-posted" />
            <Stat label="New reviews" value={reviews.new} testId="results-reviews-new" />
          </dl>
          <p className="pl-results-detail pl-small pl-muted">
            <span data-testid="results-turned-into-posts">
              {posts.turnedIntoPosts} {posts.turnedIntoPosts === 1 ? "review became a post" : "reviews became posts"}
            </span>
            {rating ? <span data-testid="results-rating">Rating {rating}</span> : null}
          </p>
        </>
      )}
    </section>
  );
}
