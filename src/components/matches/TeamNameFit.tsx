"use client";

import {
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

interface TeamNameFitProps {
  name: string;
  /** Abbreviation shown instead of `name` in compact layouts. */
  code: string;
  /** Text alignment and styles for the name. */
  className?: string;
}

/**
 * Below this row width the layout counts as compact (phones, side panels) and
 * codes are used even for names that would fit, so short and long names never
 * mix ("Leeds" next to "NEW").
 */
const COMPACT_ROW_MAX_PX = 140;

interface TeamNameFitGroupValue {
  anyCompact: boolean;
  report: (id: string, compact: boolean) => void;
}

const TeamNameFitGroupContext = createContext<TeamNameFitGroupValue | null>(null);

/**
 * Makes every `TeamNameFit` inside (e.g. a whole match list) switch to codes
 * together, so one screen never shows codes next to full names.
 */
export function TeamNameFitGroup({ children }: { children: ReactNode }) {
  const [compactIds, setCompactIds] = useState<ReadonlySet<string>>(() => new Set());
  const report = useCallback((id: string, compact: boolean) => {
    setCompactIds((prev) => {
      if (prev.has(id) === compact) return prev;
      const next = new Set(prev);
      if (compact) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const value = useMemo(
    () => ({ anyCompact: compactIds.size > 0, report }),
    [compactIds, report]
  );
  return (
    <TeamNameFitGroupContext.Provider value={value}>{children}</TeamNameFitGroupContext.Provider>
  );
}

/**
 * Full team name that switches to its code when its row is compact or too
 * narrow for the name. The row takes the parent's full width, so its width
 * does not depend on which text is shown; a hidden copy of the full name is
 * measured against it, and the choice flips back when the space grows.
 * Server rendering and the first paint show the full name with truncation.
 */
export function TeamNameFit({ name, code, className = "" }: TeamNameFitProps) {
  const rowRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const [compact, setCompact] = useState(false);
  const group = useContext(TeamNameFitGroupContext);
  const groupReport = group?.report;
  const id = useId();
  const useCode = group ? group.anyCompact : compact;

  useLayoutEffect(() => {
    const row = rowRef.current;
    const measure = measureRef.current;
    if (!row || !measure) return;
    const update = () => {
      const width = row.clientWidth;
      setCompact(width < COMPACT_ROW_MAX_PX || measure.offsetWidth > width + 0.5);
    };
    update();
    // The hidden copy is watched too: its width changes when web fonts finish loading.
    const observer = new ResizeObserver(update);
    observer.observe(row);
    observer.observe(measure);
    return () => observer.disconnect();
  }, [name]);

  useLayoutEffect(() => {
    if (!groupReport) return;
    groupReport(id, compact);
    return () => groupReport(id, false);
  }, [groupReport, id, compact]);

  return (
    <div ref={rowRef} className="relative w-full min-w-0">
      <span
        ref={measureRef}
        aria-hidden="true"
        className={`invisible absolute left-0 top-0 whitespace-nowrap ${className}`}
      >
        {name}
      </span>
      <p title={useCode ? name : undefined} className={`truncate whitespace-nowrap ${className}`}>
        {useCode ? (
          <>
            <span aria-hidden="true">{code}</span>
            <span className="sr-only">{name}</span>
          </>
        ) : (
          name
        )}
      </p>
    </div>
  );
}
