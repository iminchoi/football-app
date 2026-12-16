import { getPositionLine, type Player } from "../types/index.ts";

/** One real per-match stat as a label and its display value; no derived gauge or grade. */
export interface RealMatchStatRow {
  label: string;
  valueText: string;
}

/**
 * Return true when the player carries real match performance stats from API-Football
 * (`players[].players[].statistics[0]`) such as passes, shots, tackles, duels, or saves.
 */
export function hasRealPlayerMatchStats(
  player?: Pick<Player, "stats"> | null
): boolean {
  const s = player?.stats;
  if (!s) return false;
  return (
    s.passesTotal !== undefined ||
    s.passAccuracy !== undefined ||
    s.shotsTotal !== undefined ||
    s.tackles !== undefined ||
    s.interceptions !== undefined ||
    s.blocks !== undefined ||
    s.dribblesAttempted !== undefined ||
    s.duelsTotal !== undefined ||
    s.saves !== undefined ||
    s.goalsConceded !== undefined ||
    s.minutesPlayed !== undefined
  );
}

/** Format `success/attempts (rate%)`, or `0/0` when nothing was attempted. */
function formatRatio(success: number, attempts: number): string {
  if (attempts <= 0) return "0/0";
  return `${success}/${attempts} (${Math.round((success / attempts) * 100)}%)`;
}

/**
 * Build real API-backed stat rows ordered by position line. Only values API-Football
 * actually delivered are shown; missing metrics are skipped rather than estimated.
 */
export function buildRealMatchStatRows(
  player: Pick<Player, "position" | "stats">
): RealMatchStatRow[] {
  const s = player.stats;
  if (!s || !hasRealPlayerMatchStats(player)) return [];

  const pos = getPositionLine(player.position);
  const rows: RealMatchStatRow[] = [];

  const pushPassRow = () => {
    const total = s.passesTotal;
    const accurate = s.passAccuracy;
    if (total === undefined && accurate === undefined) return;
    const valueText =
      total !== undefined && accurate !== undefined
        ? formatRatio(Math.min(accurate, total), total)
        : total !== undefined
        ? `${total}회`
        : `${accurate}회 성공`;
    rows.push({ label: "패스 (성공/시도 · 성공률)", valueText });
  };

  const pushKeyPassRow = () => {
    if (s.keyPasses === undefined && s.passesTotal === undefined) return;
    rows.push({ label: "키패스", valueText: `${s.keyPasses ?? 0}회` });
  };

  const pushShotsRow = () => {
    if (s.shotsTotal === undefined && s.shotsOnTarget === undefined) return;
    const total = s.shotsTotal ?? s.shotsOnTarget ?? 0;
    const on = Math.min(total, s.shotsOnTarget ?? 0);
    rows.push({ label: "유효 슈팅 / 전체 슈팅", valueText: `${on}/${total}` });
  };

  const pushGoalsAssistsRow = () => {
    rows.push({
      label: "득점 / 도움",
      valueText: `${s.goals ?? 0}골 · ${s.assists ?? 0}도움`,
    });
  };

  const pushDribblesRow = () => {
    if (s.dribblesAttempted === undefined && s.dribblesSuccess === undefined) return;
    const attempts = s.dribblesAttempted ?? s.dribblesSuccess ?? 0;
    const success = Math.min(attempts, s.dribblesSuccess ?? 0);
    rows.push({ label: "드리블 성공", valueText: formatRatio(success, attempts) });
  };

  const pushDuelsRow = () => {
    if (s.duelsTotal === undefined && s.duelsWon === undefined) return;
    const total = s.duelsTotal ?? s.duelsWon ?? 0;
    const won = Math.min(total, s.duelsWon ?? 0);
    rows.push({ label: "볼 경합 성공", valueText: formatRatio(won, total) });
  };

  const pushDefensiveRow = () => {
    if (
      s.tackles === undefined &&
      s.interceptions === undefined &&
      s.blocks === undefined
    ) {
      return;
    }
    rows.push({
      label: "태클 / 가로채기 / 블로킹",
      valueText: `${s.tackles ?? 0} / ${s.interceptions ?? 0} / ${s.blocks ?? 0}`,
    });
  };

  const pushSavesRow = () => {
    if (s.saves === undefined) return;
    rows.push({ label: "선방 (세이브)", valueText: `${s.saves}회` });
  };

  const pushConcededRow = () => {
    if (s.goalsConceded === undefined) return;
    rows.push({ label: "실점", valueText: `${s.goalsConceded}골` });
  };

  const pushMinutesRow = () => {
    if (s.minutesPlayed === undefined) return;
    rows.push({ label: "출전 시간", valueText: `${s.minutesPlayed}분` });
  };

  if (pos === "GK") {
    pushSavesRow();
    pushConcededRow();
    pushPassRow();
    pushDuelsRow();
    pushMinutesRow();
  } else if (pos === "DF") {
    pushPassRow();
    pushDefensiveRow();
    pushDuelsRow();
    pushKeyPassRow();
    pushGoalsAssistsRow();
    pushMinutesRow();
  } else if (pos === "MF") {
    pushPassRow();
    pushKeyPassRow();
    pushGoalsAssistsRow();
    pushShotsRow();
    pushDribblesRow();
    pushDefensiveRow();
    pushDuelsRow();
  } else {
    pushGoalsAssistsRow();
    pushShotsRow();
    pushPassRow();
    pushKeyPassRow();
    pushDribblesRow();
    pushDuelsRow();
    pushMinutesRow();
  }

  return rows;
}
