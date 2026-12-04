"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { CsrfInput } from "@/components/CsrfInput";

/**
 * "Import to school" for one Arbor assessment set, with visible progress.
 *
 * The import is a plain form POST that can run for a minute or more while
 * Arbor is read, so the browser shows nothing by itself. This marks the
 * pressed button as busy, shows a progress card with the set, its sheet count
 * and elapsed time, and locks every other import button so a second import
 * cannot be started on top of the first. The server redirects back with the
 * result when it finishes.
 *
 * The server cannot report per-sheet progress over a single form POST, so the
 * bar is indeterminate rather than a made-up percentage.
 */

type ImportInProgress = { cycleKey: string; label: string; sheets: number; startedAt: number };

let current: ImportInProgress | null = null;
const listeners = new Set<() => void>();
const store = {
  get: () => current,
  set(next: ImportInProgress | null) {
    current = next;
    for (const listener of listeners) listener();
  },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

function useImportInProgress() {
  return useSyncExternalStore(store.subscribe, store.get, () => null);
}

function Spinner() {
  return <span aria-hidden className="inline-block h-3.5 w-3.5 shrink-0 rounded-full border-2 border-current border-r-transparent motion-safe:animate-spin" />;
}

type CommonProps = { cycleKey: string; label: string; sheets: number; children: string; className?: string };

/**
 * Standalone form (`action` + `csrfToken`), or, inside another form, a submit
 * button that posts to `formAction` instead of the parent form's action.
 */
export function ImportCycleButton(props: CommonProps & ({ action: string; csrfToken: string; formAction?: never } | { formAction: string; action?: never; csrfToken?: never })) {
  const busy = useImportInProgress();
  const isThis = busy?.cycleKey === props.cycleKey;
  const locked = Boolean(busy) && !isThis;

  const start = (event: { preventDefault(): void }) => {
    if (store.get()) {
      event.preventDefault();
      return;
    }
    const next = { cycleKey: props.cycleKey, label: props.label, sheets: props.sheets, startedAt: Date.now() };
    // Update after the browser has begun the submission: re-rendering the
    // pressed button during its own click can cancel the submit in some browsers.
    setTimeout(() => store.set(next), 0);
  };

  const className = props.className ?? "inline-flex items-center justify-center gap-2 rounded-sm border border-border bg-[var(--surface-container-lowest)] px-3 py-1.5 text-sm font-semibold text-[var(--on-surface)] hover:border-accent disabled:cursor-not-allowed disabled:opacity-50";
  const content = isThis ? <><Spinner />Importing…</> : props.children;

  if (props.formAction) {
    return (
      <button type="submit" formAction={props.formAction} name="importCycleKey" value={props.cycleKey} onClick={start} disabled={locked} aria-busy={isThis} className={className}>
        {content}
      </button>
    );
  }
  return (
    <form method="post" action={props.action} onSubmit={start} className="shrink-0">
      <CsrfInput token={props.csrfToken ?? ""} />
      <input type="hidden" name="importCycleKey" value={props.cycleKey} />
      <button type="submit" disabled={locked} aria-busy={isThis} className={className}>{content}</button>
    </form>
  );
}

function formatElapsed(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Rendered once on the page: the progress card shown while an import runs. */
export function ImportCycleProgress() {
  const busy = useImportInProgress();
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [busy]);

  // Coming back to this page with the browser's Back button restores it from
  // cache with the old state. Clear it so the buttons work again.
  useEffect(() => {
    const reset = (event: PageTransitionEvent) => { if (event.persisted) store.set(null); };
    window.addEventListener("pageshow", reset);
    return () => window.removeEventListener("pageshow", reset);
  }, []);

  if (!busy) return null;
  const elapsed = now - busy.startedAt;
  return (
    <>
    <style>{"@keyframes anaxi-import-bar{0%{transform:translateX(-100%)}100%{transform:translateX(250%)}}"}</style>
    <div role="status" aria-live="polite" className="fixed inset-x-4 bottom-4 z-50 mx-auto max-w-lg rounded-md border border-border bg-[var(--surface-container-lowest)] p-4 shadow-lg sm:inset-x-auto sm:right-6">
      <div className="flex items-start gap-3">
        <span className="mt-0.5 text-accent"><Spinner /></span>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold text-[var(--on-surface)]">Importing {busy.label}</div>
          <div className="mt-0.5 text-xs text-muted">
            Reading {busy.sheets} subject sheet{busy.sheets === 1 ? "" : "s"} from Arbor · {formatElapsed(elapsed)} elapsed
          </div>
          <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-[var(--surface-container)]">
            <div className="h-full w-2/5 rounded-full bg-accent motion-safe:[animation:anaxi-import-bar_1.4s_ease-in-out_infinite] motion-reduce:w-full motion-reduce:opacity-60" />
          </div>
          <div className="mt-2 text-xs text-muted">
            {elapsed > 90_000
              ? "Still working. Large sets can take a few minutes. Keep this page open."
              : "Usually under a minute or two. Keep this page open; you'll see the result here when it finishes."}
          </div>
        </div>
      </div>
    </div>
    </>
  );
}
