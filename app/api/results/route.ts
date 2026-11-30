import { NextRequest, NextResponse } from "next/server";
import { ownerRoute } from "../../../lib/authorization";
import { RESULTS_PERIODS, resultsFor, type ResultsPeriod } from "../../../lib/services/results";

async function handleGET(req: NextRequest) {
  const businessId = Number(req.nextUrl.searchParams.get("businessId"));
  if (!Number.isSafeInteger(businessId) || businessId <= 0) {
    return NextResponse.json({ error: "valid businessId is required" }, { status: 400 });
  }
  const requested = req.nextUrl.searchParams.get("period") ?? "this_month";
  if (!RESULTS_PERIODS.includes(requested as ResultsPeriod)) {
    return NextResponse.json({ error: "invalid period" }, { status: 400 });
  }
  return NextResponse.json(await resultsFor(businessId, requested as ResultsPeriod));
}

export const GET = ownerRoute(handleGET);
