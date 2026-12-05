"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { TeachingNowLesson, TeachingNowResult } from "@/modules/home/teachingNow";
import styles from "./LeaderBriefing.module.css";

const REFRESH_MS = 5 * 60 * 1000;
const COLLAPSED = 5;

const initials = (name: string) => name.trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join("");

function lastObserved(lesson: TeachingNowLesson) {
  if (lesson.daysSinceObserved === null) return "Not yet observed";
  if (lesson.daysSinceObserved === 0) return "Observed today";
  if (lesson.daysSinceObserved === 1) return "Last observed yesterday";
  return `Last observed ${lesson.daysSinceObserved} days ago`;
}

function observeHref(lesson: TeachingNowLesson) {
  const params = new URLSearchParams({ teacherId: lesson.teacherId, classCode: lesson.className, subject: lesson.subject });
  return `/observe/new?${params.toString()}`;
}

/**
 * Live lessons from Arbor, ranked by who has gone longest without a visit.
 * Renders nothing for schools without an Arbor connection.
 */
export function TeachingNowCard() {
  const [result, setResult] = useState<TeachingNowResult | null>(null);
  const [failed, setFailed] = useState(false);
  const [view, setView] = useState<"now" | "next">("now");
  const [expanded, setExpanded] = useState(false);

  const load = useCallback(async (refresh = false) => {
    try {
      const response = await fetch(`/api/home/teaching-now${refresh ? "?refresh=1" : ""}`, { cache: "no-store" });
      if (!response.ok) throw new Error(String(response.status));
      setResult(await response.json());
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(() => load(), REFRESH_MS);
    const onFocus = () => document.visibilityState === "visible" && load();
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [load]);

  if (result?.status === "not-connected") return null;

  const lessons = result?.status === "ok" ? (view === "now" ? result.now : result.next) : [];
  const shown = expanded ? lessons : lessons.slice(0, COLLAPSED);

  return (
    <section className={`${styles.panel} ${styles.nowPanel}`} aria-labelledby="teaching-now-title" aria-busy={!result && !failed}>
      <div className={styles.head}>
        <div>
          <span className={styles.eyebrow}>Live from Arbor{result?.status === "ok" ? ` · updated ${new Date(result.fetchedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" })}` : ""}</span>
          <h2 id="teaching-now-title">Who to observe now</h2>
        </div>
        {result?.status === "ok" && (
          <div className={styles.segmented} role="tablist" aria-label="Lesson time">
            <button type="button" role="tab" aria-selected={view === "now"} onClick={() => { setView("now"); setExpanded(false); }}>
              Now <span>{result.now.length}</span>
            </button>
            <button type="button" role="tab" aria-selected={view === "next"} disabled={!result.nextStart} onClick={() => { setView("next"); setExpanded(false); }}>
              {result.nextStart ? `Next · ${result.nextStart}` : "Next"} <span>{result.next.length}</span>
            </button>
          </div>
        )}
      </div>

      {!result && !failed && <p className={styles.nowEmpty}>Reading today’s timetable…</p>}
      {failed && <p className={styles.nowEmpty}>The live timetable could not be loaded. <button type="button" className={styles.inlineButton} onClick={() => load(true)}>Try again</button></p>}
      {result?.status === "unavailable" && (
        <p className={styles.nowEmpty}>Arbor’s timetable could not be read right now. <button type="button" className={styles.inlineButton} onClick={() => load(true)}>Try again</button></p>
      )}
      {result?.status === "ok" && !lessons.length && (
        <p className={styles.nowEmpty}>
          {view === "now"
            ? result.nextStart ? `No lessons are running right now. The next lessons start at ${result.nextStart}.` : "No more lessons today."
            : "No more lessons today."}
        </p>
      )}

      {shown.map((lesson) => (
        <Link key={`${lesson.lessonId}:${lesson.teacherId}`} className={styles.row} href={observeHref(lesson)}>
          <span className={styles.avatar} aria-hidden="true">{initials(lesson.teacherName)}</span>
          <div>
            <h3>{lesson.teacherName}</h3>
            <p>{lesson.className}{lesson.subject && lesson.subject !== lesson.className ? ` · ${lesson.subject}` : ""}</p>
            <small>{lesson.room ? `${lesson.room} · ` : "Room not set · "}{lesson.start}–{lesson.end} · {lastObserved(lesson)}</small>
          </div>
          <span className={lesson.daysSinceObserved === null ? `${styles.tag} ${styles.urgent}` : styles.tag}>Observe</span>
          <span className={styles.arrow}>→</span>
        </Link>
      ))}

      {lessons.length > COLLAPSED && (
        <div className={styles.footer}>
          <button type="button" className={styles.inlineButton} onClick={() => setExpanded((v) => !v)}>
            {expanded ? "Show fewer" : `Show all ${lessons.length} lessons`}
          </button>
        </div>
      )}
      {result?.status === "ok" && lessons.length > 0 && (
        <p className={styles.note}>Ordered by longest since last observation, using today’s lessons in Arbor.</p>
      )}
    </section>
  );
}
