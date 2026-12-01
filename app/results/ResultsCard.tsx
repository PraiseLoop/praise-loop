"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { apiFetch } from "../apiFetch";
import { useBusiness } from "../AppShell";
import { RESULTS_PERIODS, RESULTS_PERIOD_LABELS, type ResultsPeriod } from "../../lib/resultsPeriods";
import type { GoogleDay, Results } from "../../lib/services/results";

type Loaded = { businessId: number | string; results: Results };
type MetricId = "views" | "websiteClicks" | "directions" | "calls";

const GOOGLE_METRICS: { id: MetricId; label: string; testId: string }[] = [
  { id: "views", label: "Profile views", testId: "results-google-views" },
  { id: "websiteClicks", label: "Website clicks", testId: "results-google-website-clicks" },
  { id: "directions", label: "Directions", testId: "results-google-directions" },
  { id: "calls", label: "Calls", testId: "results-google-calls" }
];

function Stat({ label, value, testId }: { label: string; value: number; testId: string }) {
  return (
    <div className="pl-results-stat">
      <dt className="pl-small pl-muted">{label}</dt>
      <dd data-testid={testId}>{value.toLocaleString()}</dd>
    </div>
  );
}

// "2026-11-27" → "Nov 27" without shifting the calendar day through a timezone.
function shortDay(day: string) {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
}

// One daily chart, driven by the selected metric tab (#330). Every bar comes
// from a stored Google day; the marigold dots come from our own posted days.
function DailyChart({ days, postedDays, metric, label, total, periodLabel }: {
  days: GoogleDay[];
  postedDays: string[];
  metric: MetricId;
  label: string;
  total: number;
  periodLabel: string;
}) {
  if (!days.length) return null;
  const max = Math.max(1, ...days.map(day => day[metric]));
  const posted = new Set(postedDays);
  const first = days[0].day, last = days[days.length - 1].day;
  const description = `${label} by day: ${total.toLocaleString()} ${label.toLowerCase()} in ${periodLabel}, across ${days.length} days from ${shortDay(first)} to ${shortDay(last)}. Days you posted are marked with a dot.`;

  return (
    <div className="pl-chart-wrap">
      <div className="pl-chart" role="img" aria-label={description} data-testid="results-chart">
        {days.map(day => (
          <div key={day.day} className="pl-chart-day" title={`${shortDay(day.day)}: ${day[metric].toLocaleString()}${posted.has(day.day) ? " · posted" : ""}`}>
            <span className="pl-chart-bar" style={{ height: `${Math.max(2, (day[metric] / max) * 100)}%` }} />
            {posted.has(day.day) ? <span className="pl-chart-post" data-testid="results-posted-day" data-day={day.day} aria-hidden="true" /> : null}
          </div>
        ))}
      </div>
      <div className="pl-chart-axis pl-small pl-muted"><span>{shortDay(first)}</span><span>{shortDay(last)}</span></div>
      <p className="pl-chart-legend pl-small pl-muted"><span className="pl-chart-post" aria-hidden="true" />Days you posted</p>
    </div>
  );
}

// Own numbers and Google's own numbers live on their own Results page now (#330).
// Free plans and owners without a Google connection keep the same behaviour: our
// numbers, plus an invitation, never a fake connection or invented data.
export default function ResultsCard() {
  const { business } = useBusiness();
  const businessId = business?.id;
  const [period, setPeriod] = useState<ResultsPeriod>("this_month");
  const [metric, setMetric] = useState<MetricId>("views");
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
        // Read-only page: a failed request leaves the numbers out.
      }
    })();
    return () => { active = false; };
  }, [businessId, period]);

  // Never show numbers from an earlier business or period while the new one loads.
  if (!loaded || String(loaded.businessId) !== String(businessId) || loaded.results.period !== period) return null;
  const { results } = loaded;
  const { posts, reviews, google } = results;
  const rating = reviews.average === null ? null : `${reviews.trend && reviews.startingAverage !== null ? `${reviews.startingAverage.toFixed(1)} → ` : ""}${reviews.average.toFixed(1)}`;
  const selected = GOOGLE_METRICS.find(item => item.id === metric)!;
  const total = google ? google[metric] : 0;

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
      {google ? (
        <div className="pl-results-google" data-testid="results-google">
          <h3 className="pl-small pl-muted">On Google</h3>
          <div className="pl-results-metrics" role="tablist" aria-label="Google metrics">
            {GOOGLE_METRICS.map(item => (
              <button key={item.id} id={`results-metric-${item.id}`} type="button" role="tab"
                aria-selected={metric === item.id} aria-controls="results-google-panel"
                className={`pl-btn pl-results-metric${metric === item.id ? " pl-results-metric-active" : ""}`}
                onClick={() => setMetric(item.id)}>
                <span>{item.label}</span>
                <strong data-testid={item.testId}>{google[item.id].toLocaleString()}</strong>
              </button>
            ))}
          </div>
          <div id="results-google-panel" role="tabpanel" aria-labelledby={`results-metric-${metric}`}>
            <DailyChart days={google.daily} postedDays={results.postedDays} metric={metric} label={selected.label}
              total={total} periodLabel={RESULTS_PERIOD_LABELS[period]} />
          </div>
          <p className="pl-small pl-muted" data-testid="results-google-note">
            Google reports these a day or two late <span style={{ whiteSpace: "nowrap" }}>(latest: {shortDay(google.lastDay)})</span>
          </p>
        </div>
      ) : results.googleOffered ? (
        <p className="pl-results-invite pl-small pl-muted" data-testid="results-google-invite">
          Want Google numbers? <Link href="/reviews">Connect your Google Business Profile</Link> on the Reviews page. Google numbers are a paid feature; your own numbers stay available on every plan.
        </p>
      ) : null}
      {/* #312 part 2 may mark the first Google posting day here. Never phrase these
          profile-level numbers as caused by a post. */}
    </section>
  );
}
