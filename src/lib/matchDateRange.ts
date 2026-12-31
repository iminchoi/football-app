/**
 * Dates whose match lists the app shows, as days before and after today. Each list that is not
 * stored costs an API call, and anybody can ask for a date without signing in.
 */
export const MATCH_DATE_RANGE_DAYS = { PAST: 60, FUTURE: 30 } as const;

function shiftDate(date: string, days: number): string {
  return new Date(Date.parse(date) + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** First and last date (`YYYY-MM-DD`) around `today`. */
export function getMatchDateRange(today: string): { first: string; last: string } {
  return {
    first: shiftDate(today, -MATCH_DATE_RANGE_DAYS.PAST),
    last: shiftDate(today, MATCH_DATE_RANGE_DAYS.FUTURE),
  };
}

export function isInMatchDateRange(date: string, today: string): boolean {
  const { first, last } = getMatchDateRange(today);
  return date >= first && date <= last;
}
