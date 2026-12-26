import { redirect } from "next/navigation";

// The old quote and caption tool. Its work now happens in onboarding and on This Week.
export default function QuotesPage() { redirect("/approval"); }
