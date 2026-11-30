/** Shared (client + server) period vocabulary for the Results card. */
export const RESULTS_PERIODS = ["this_month", "last_month", "all_time"] as const;
export type ResultsPeriod = (typeof RESULTS_PERIODS)[number];

export const RESULTS_PERIOD_LABELS: Record<ResultsPeriod, string> = {
  this_month: "This month",
  last_month: "Last month",
  all_time: "All time"
};
