"use client";

import { useTransition } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

export function StudentCycleSelector({ cycles, selectedCycleId }: {
  cycles: { id: string; label: string }[];
  selectedCycleId: string;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [pending, startTransition] = useTransition();
  return (
    <div className="mb-5" aria-busy={pending}>
      <label htmlFor="student-attainment-cycle" className="mb-2 block text-sm font-medium">Assessment cycle</label>
      <select id="student-attainment-cycle" value={selectedCycleId} disabled={pending}
        className="w-full rounded-md border border-border bg-surface p-2 text-sm text-text"
        onChange={(event) => {
          const params = new URLSearchParams(searchParams.toString());
          params.set("cycleId", event.target.value);
          startTransition(() => router.replace(`${pathname}?${params.toString()}#attainment`, { scroll: false }));
        }}>
        {cycles.map((cycle, index) => <option key={cycle.id} value={cycle.id}>{cycle.label}{index === 0 ? " (most recent)" : ""}</option>)}
      </select>
      <p className="mt-2 text-xs text-muted">Choose a cycle to view earlier results. Most recent is based on assessment dates.</p>
    </div>
  );
}
