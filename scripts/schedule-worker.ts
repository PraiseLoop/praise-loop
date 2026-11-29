// Retired due-time CLI: it must never submit posts or change local statuses.
// Automatic publishing runs only in the supervised worker, behind POSTING_MODE.
// Without a verified Meta app and an owner-approved live test nothing is sent.
console.error("Scheduling unavailable: no verified Meta connection. See docs/integrations.md; no posts submitted or statuses changed.");
process.exitCode=1;
