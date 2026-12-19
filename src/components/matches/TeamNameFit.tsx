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
  /** Abbreviation shown instead of `name` when the full name does not fit. */
  code: string;
  /** `end` right-aligns the name (home side); `start` left-aligns it (away side). */
  align: "start" | "end";
  /** Control kept next to the name on its outer side (e.g. the follow bell). */
  adornment?: ReactNode;
  /** Text styles for the name. */
  className?: string;
}

/** Matches the `gap-0.5` between the adornment and the name. */
const ADORNMENT_GAP_PX = 2;

interface TeamNameFitGroupValue {
  anyOverflow: boolean;
  report: (id: string, overflows: boolean) => void;
}

const TeamNameFitGroupContext = createContext<TeamNameFitGroupValue | null>(null);

/**
 * Makes every `TeamNameFit` inside switch to codes together, so one match
 * never shows a code next to a full name.
 */
export function TeamNameFitGroup({ children }: { children: ReactNode }) {
  const [overflowIds, setOverflowIds] = useState<ReadonlySet<string>>(() => new Set());
  const report = useCallback((id: string, overflows: boolean) => {
    setOverflowIds((prev) => {
      if (prev.has(id) === overflows) return prev;
      const next = new Set(prev);
      if (overflows) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const value = useMemo(
    () => ({ anyOverflow: overflowIds.size > 0, report }),
    [overflowIds, report]
  );
  return (
    <TeamNameFitGroupContext.Provider value={value}>{children}</TeamNameFitGroupContext.Provider>
  );
}

/**
 * Full team name that switches to its code once the row is narrower than the
 * name (narrow phones, side panels). The row fills its flex parent, so its
 * width does not depend on which text is shown; a hidden copy of the full name
 * is measured against it, and the choice flips back when the space grows.
 * Server rendering and the first paint show the full name with truncation.
 */
export function TeamNameFit({ name, code, align, adornment, className = "" }: TeamNameFitProps) {
  const rowRef = useRef<HTMLDivElement>(null);
  const adornmentRef = useRef<HTMLSpanElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const [overflows, setOverflows] = useState(false);
  const group = useContext(TeamNameFitGroupContext);
  const groupReport = group?.report;
  const id = useId();
  const useCode = group ? group.anyOverflow : overflows;

  useLayoutEffect(() => {
    const row = rowRef.current;
    const measure = measureRef.current;
    if (!row || !measure) return;
    const update = () => {
      const adornmentWidth = adornmentRef.current
        ? adornmentRef.current.offsetWidth + ADORNMENT_GAP_PX
        : 0;
      setOverflows(measure.offsetWidth > row.clientWidth - adornmentWidth + 0.5);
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
    groupReport(id, overflows);
    return () => groupReport(id, false);
  }, [groupReport, id, overflows]);

  const adornmentNode = adornment ? (
    <span ref={adornmentRef} className="inline-flex shrink-0">
      {adornment}
    </span>
  ) : null;

  return (
    <div
      ref={rowRef}
      className={`relative flex min-w-0 flex-1 items-center gap-0.5 ${
        align === "end" ? "justify-end" : "justify-start"
      }`}
    >
      <span
        ref={measureRef}
        aria-hidden="true"
        className={`invisible absolute left-0 top-0 whitespace-nowrap ${className}`}
      >
        {name}
      </span>
      {align === "end" && adornmentNode}
      <span
        title={useCode ? name : undefined}
        className={`min-w-0 truncate whitespace-nowrap ${className}`}
      >
        {useCode ? (
          <>
            <span aria-hidden="true">{code}</span>
            <span className="sr-only">{name}</span>
          </>
        ) : (
          name
        )}
      </span>
      {align === "start" && adornmentNode}
    </div>
  );
}
