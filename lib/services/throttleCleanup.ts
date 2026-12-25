import { query } from "../db";

/**
 * `password_throttle` buckets can hold a client IP address and belong to no owner, so
 * account deletion cannot remove them (#342). Keep a bucket only while it is useful:
 * a week outlasts the longest block (24 hours), so repeat attempts still back off.
 */
export const THROTTLE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export async function throttleCleanupTick(now = Date.now()): Promise<{ deleted: number }> {
  const result = await query(
    `DELETE FROM password_throttle
      WHERE updated_at < $1 AND (blocked_until IS NULL OR blocked_until <= $2)`,
    [new Date(now - THROTTLE_RETENTION_MS), new Date(now)]
  );
  return { deleted: result.rowCount ?? 0 };
}
