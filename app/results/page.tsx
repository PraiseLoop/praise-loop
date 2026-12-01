"use client";

import Link from "next/link";
import { useBusiness } from "../AppShell";
import ResultsCard from "./ResultsCard";

export default function ResultsPage() {
  const { business, status } = useBusiness();

  if (status === "loading") return <p className="pl-muted" role="status">Loading your results…</p>;
  if (!business) {
    return (
      <div className="pl-empty">
        <h2>Let’s set up your business</h2>
        <p className="pl-muted">Add your brand and reviews, and we’ll start making posts.</p>
        <Link href="/onboarding" className="pl-btn pl-btn-primary pl-btn-lg">Get started</Link>
      </div>
    );
  }

  return (
    <>
      <header className="pl-header">
        <div className="pl-header-text">
          <span className="pl-eyebrow">Results</span>
          <h1 className="pl-title">How things are going</h1>
          <p className="pl-lede">What PraiseLoop made from your reviews, and what Google saw on your profile. Nothing here is attributed to a single post.</p>
        </div>
      </header>
      <ResultsCard />
    </>
  );
}
