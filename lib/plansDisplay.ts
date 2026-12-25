import type { EntitlementLimits, Plan } from "./services/entitlements";

// Copy and formatting for the public plans page (#134). The values are read
// from PLAN_LIMITS by the caller, so the page and the server cannot disagree;
// this module only words them. Type-only imports keep the database layer out
// of bundles that render the comparison.

export const PLAN_ORDER: Plan[] = ["free", "pro", "business"];

export const publicPlanName: Record<Plan, string> = { free: "Free", pro: "Pro", business: "Business" };

export type PlanComparisonRow = {
  /** The limit this row explains; a test checks every shipped or planned limit has a row. */
  key: keyof EntitlementLimits;
  label: string;
  /** Shown once under the comparison when the limit alone would overpromise. */
  note?: string;
  value: (limits: EntitlementLimits) => string;
};

const count = (value: number, one: string, many: string) => `${value} ${value === 1 ? one : many}`;

const notAvailable = "Planned — not available yet";

// Limits with a feature that exists and is enforced on the server. A row may
// only show a plan's value for one of these; tests/unit/plans.test.ts fails when a
// limit without a feature behind it is advertised as available.
export const SHIPPED_LIMITS = ["postsPerWeek", "templates", "watermark", "reviewSync", "brandVoice", "businesses"] as const;
// Limits with no feature available yet: they read as planned, never included.
// Automatic posting stays planned until Meta verification/App Review (#263); the
// entitlement remains on paid plans so it can be switched on later.
export const PLANNED_LIMITS = ["automaticPosting", "aiReplies"] as const;
// Kept off the comparison until the feature ships.
export const UNLISTED_LIMITS = [] as const;

export const PLAN_ROWS: PlanComparisonRow[] = [
  { key: "postsPerWeek", label: "Posts each week, per business", value: l => count(l.postsPerWeek, "post", "posts") },
  { key: "templates", label: "Quote-card designs", value: l => count(l.templates, "design", "designs") },
  { key: "watermark", label: "Watermark on images", value: l => l.watermark ? "Small PraiseLoop watermark" : "No watermark" },
  {
    key: "automaticPosting",
    label: "Automatic posting",
    note: "Automatic posting to Instagram and Facebook is planned but not available yet. Until it ships, post approved drafts from your phone with the share sheet.",
    value: l => l.automaticPosting ? notAvailable : "Not included"
  },
  { key: "reviewSync", label: "Google review sync", value: l => l.reviewSync ? "Included" : "Not included" },
  {
    key: "aiReplies",
    label: "AI review replies",
    note: "AI review replies are planned for Pro and Business but are not available yet.",
    value: l => l.aiReplies ? notAvailable : "Not included"
  },
  {
    key: "brandVoice",
    label: "Brand voice",
    note: "Brand voice learns a short, editable profile from your own public website; nothing is scraped from social accounts.",
    value: l => l.brandVoice ? "Learn from your website" : "Not included"
  },
  { key: "businesses", label: "Businesses", value: l => count(l.businesses, "business", "businesses") }
];

export type ComparedRow = { key: keyof EntitlementLimits; label: string; note?: string; values: Record<Plan, string> };

/** The comparison for each plan, worded from the limits the server enforces. */
export function planComparison(limits: Record<Plan, EntitlementLimits>): ComparedRow[] {
  return PLAN_ROWS.map(row => ({
    key: row.key,
    label: row.label,
    note: row.note,
    values: Object.fromEntries(PLAN_ORDER.map(plan => [plan, row.value(limits[plan])])) as Record<Plan, string>
  }));
}

/** Each note once, in row order, for the "Good to know" list under the plans. */
export function planNotes(rows: ComparedRow[]): string[] {
  return [...new Set(rows.flatMap(row => row.note ? [row.note] : []))];
}

// Prices were recorded with the Stripe checkout decision (#223) and published in
// the same change, as tests/unit/plans.test.ts requires. Business pricing is still
// open (#222), so it points to a conversation rather than an invented number.
export const PLAN_PRICING: Record<Plan, string> = {
  free: "Free",
  pro: "CA$29.99 a month, plus tax",
  business: "Contact us for pricing"
};
