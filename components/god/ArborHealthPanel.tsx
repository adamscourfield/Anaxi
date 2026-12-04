import { CsrfInput } from "@/components/CsrfInput";
import { Card } from "@/components/ui/card";
import { SubmitButton } from "@/components/ui/submit-button";
import { H3, MetaText } from "@/components/ui/typography";
import { HEALTH_FEEDS, HEALTH_FEED_LABEL, describeAge, type FeedFreshness, type HealthFeed, type HealthScanResult } from "@/lib/integrations/arbor/healthScan";

type RowState = "ok" | "warning" | "danger" | "neutral";

const PILL: Record<RowState, string> = {
  ok: "bg-success/10 text-success",
  warning: "bg-[#fff4e5] text-[#9a5b00]",
  danger: "bg-[var(--pill-error-bg)] text-error",
  neutral: "bg-[var(--surface-container)] text-muted",
};

function Pill({ state, children }: { state: RowState; children: string }) {
  return <span className={`inline-flex shrink-0 items-center rounded-full px-2.5 py-0.5 text-xs font-semibold ${PILL[state]}`}>{children}</span>;
}

function freshnessPill(freshness: FeedFreshness | undefined): { state: RowState; label: string } {
  switch (freshness?.state) {
    case "ok": return { state: "ok", label: "Up to date" };
    case "stale": return { state: "warning", label: "Stale" };
    case "stuck": return { state: "danger", label: "Timed out" };
    case "failing": return { state: "danger", label: "Failing" };
    case "never": return { state: "neutral", label: "Never synced" };
    case "untracked": return { state: "neutral", label: "Not importing" };
    default: return { state: "neutral", label: "Read on demand" };
  }
}

/**
 * God Mode's single view of whether every Arbor feed works: can Anaxi still
 * read it (live scan), and has Anaxi actually pulled fresh data (sync history)?
 * Plain forms only, so it needs no client JavaScript.
 */
export function ArborHealthPanel({
  scanAction,
  refreshCatalogueAction,
  csrfToken,
  scan,
  freshness,
  now,
}: {
  scanAction: string;
  refreshCatalogueAction: string;
  csrfToken: string;
  scan: HealthScanResult | null;
  freshness: Partial<Record<HealthFeed, FeedFreshness>>;
  now: Date;
}) {
  const probeByFeed = new Map(scan?.probes.map((probe) => [probe.feed, probe]) ?? []);
  const scanAt = scan ? new Date(scan.at) : null;
  const failing = HEALTH_FEEDS.filter((feed) => probeByFeed.get(feed)?.ok === false || ["stale", "stuck", "failing"].includes(freshness[feed]?.state ?? ""));
  const added = scan?.catalogue.added ?? [];

  return (
    <Card id="health" className="scroll-mt-6 space-y-4" tone="inset">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="text-xs font-semibold uppercase tracking-[0.12em] text-accent">Health check</div>
          <H3 className="mt-1">Is every Arbor feed working?</H3>
          <MetaText className="mt-1">
            {scanAt
              ? `Last scanned ${describeAge(scanAt, now)} (${scanAt.toLocaleString("en-GB", { timeZone: "Europe/London" })}). ${failing.length ? `${failing.length} feed${failing.length === 1 ? " needs" : "s need"} attention.` : "All feeds readable and up to date."}`
              : "Scan once to check every feed against Arbor. Sync freshness below is always current."}
          </MetaText>
        </div>
        <form method="post" action={scanAction} className="shrink-0">
          <CsrfInput token={csrfToken} />
          <SubmitButton variant="primary" className="w-full sm:w-auto">Scan Arbor now</SubmitButton>
        </form>
      </div>

      <div className="overflow-hidden rounded-sm border border-border/70 bg-[var(--surface-container-lowest)]">
        <div className="hidden grid-cols-[minmax(9rem,1fr)_minmax(0,2fr)_minmax(0,2fr)] gap-4 border-b border-border/70 px-4 py-2 text-[0.6875rem] font-semibold uppercase tracking-[0.08em] text-muted sm:grid">
          <span>Feed</span><span>Arbor access (last scan)</span><span>Data in Anaxi</span>
        </div>
        <div className="divide-y divide-border/60">
          {HEALTH_FEEDS.map((feed) => {
            const probe = probeByFeed.get(feed);
            const fresh = freshness[feed];
            const pill = freshnessPill(fresh);
            return (
              <div key={feed} className="grid gap-2 px-4 py-3 sm:grid-cols-[minmax(9rem,1fr)_minmax(0,2fr)_minmax(0,2fr)] sm:gap-4">
                <span className="text-sm font-semibold text-[var(--on-surface)]">{HEALTH_FEED_LABEL[feed]}</span>
                <span className="flex min-w-0 items-start gap-2">
                  {probe ? <Pill state={probe.ok ? "ok" : "danger"}>{probe.ok ? "Readable" : "Blocked"}</Pill> : <Pill state="neutral">Not scanned</Pill>}
                  {probe ? <MetaText className="min-w-0">{probe.detail}</MetaText> : null}
                </span>
                <span className="flex min-w-0 items-start gap-2">
                  {feed === "connection" || feed === "photos" || feed === "leave"
                    ? <MetaText>{feed === "connection" ? "Used by every feed." : feed === "photos" ? "Imported by the photo job." : "Checked on demand."}</MetaText>
                    : <><Pill state={pill.state}>{pill.label}</Pill><MetaText className="min-w-0">{fresh?.message ?? ""}</MetaText></>}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {scan ? (
        <div className={`rounded-sm border p-4 ${added.length ? "border-accent/40 bg-[var(--surface-container-lowest)]" : "border-border/70 bg-[var(--surface-container-lowest)]"}`}>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0">
              <H3 className="text-base">{scan.catalogue.error ? "Could not read Arbor's assessment list" : added.length ? `${added.length} new assessment${added.length === 1 ? "" : "s"} in Arbor` : "No new assessments in Arbor"}</H3>
              <MetaText className="mt-1">
                {scan.catalogue.error
                  ? scan.catalogue.error
                  : added.length
                    ? "These are in Arbor but not yet in Anaxi's review list. Discovery picks them up on its next pass, or refresh the list now. They are only imported after you approve their cycle."
                    : `Anaxi's list matches Arbor's ${scan.catalogue.total} tracked assessment${scan.catalogue.total === 1 ? "" : "s"}.`}
                {scan.catalogue.removed.length ? ` ${scan.catalogue.removed.length} saved assessment${scan.catalogue.removed.length === 1 ? " is" : "s are"} no longer in Arbor.` : ""}
              </MetaText>
            </div>
            {added.length ? (
              <form method="post" action={refreshCatalogueAction} className="shrink-0">
                <CsrfInput token={csrfToken} />
                <SubmitButton variant="secondary" className="w-full sm:w-auto">Refresh review list</SubmitButton>
              </form>
            ) : null}
          </div>
          {added.length ? (
            <ul className="mt-3 grid gap-1 text-sm sm:grid-cols-2">
              {added.slice(0, 30).map((definition) => <li key={definition.id} className="truncate">{definition.label}</li>)}
              {added.length > 30 ? <li className="text-muted">and {added.length - 30} more</li> : null}
            </ul>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}
