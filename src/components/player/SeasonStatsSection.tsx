"use client";

import { useEffect, useState, type ReactNode } from "react";
import SeasonRadarChart from "@/components/player/SeasonRadarChart";
import { parseApiFootballPlayerNumericId } from "@/lib/playerProfile";
import type {
  PlayerSeasonStatsSuccessBody,
  PlayerSeasonStatsView,
  SeasonRadarAxisView,
} from "@/lib/playerSeasonStatsService";
import { RADAR_MIN_MINUTES } from "@/lib/radarPercentile";
import { useTradeStore } from "@/store/useTradeStore";

const RADAR_TITLE = "포지션 비교 레이더";
const MISSING_VALUE = "정보 없음";

type SeasonStatsState =
  | { kind: "loading" }
  | { kind: "failed" }
  /** `null`: no snapshot is stored for the player. */
  | { kind: "loaded"; seasonStats: PlayerSeasonStatsView | null };

/** An answer tagged with its request URL, which holds both the player and the league hint. */
interface SettledRequest {
  url: string;
  state: SeasonStatsState;
}

async function fetchSeasonStats(
  url: string,
  playerId: string,
  signal: AbortSignal
): Promise<SeasonStatsState> {
  const res = await fetch(url, { signal });
  const body = (await res.json()) as Partial<PlayerSeasonStatsSuccessBody>;
  return res.ok && body.success && body.playerId === playerId
    ? { kind: "loaded", seasonStats: body.seasonStats ?? null }
    : { kind: "failed" };
}

/**
 * Fetch `/api/players/[id]/season-stats` for an `af-p-<digits>` player; other ids have no
 * stored season and are never requested. Changing the player or league hint and unmounting
 * abort the request; an answer for another player or hint is ignored.
 */
function useSeasonStats(playerId: string, leagueId: string | undefined): SeasonStatsState {
  const supported = parseApiFootballPlayerNumericId(playerId) !== null;
  const query = leagueId ? `?leagueId=${encodeURIComponent(leagueId)}` : "";
  const url = `/api/players/${encodeURIComponent(playerId)}/season-stats${query}`;
  const [settled, setSettled] = useState<SettledRequest | null>(null);

  useEffect(() => {
    if (!supported) return;
    const controller = new AbortController();
    fetchSeasonStats(url, playerId, controller.signal)
      .catch((): SeasonStatsState => ({ kind: "failed" }))
      .then((state) => {
        if (!controller.signal.aborted) setSettled({ url, state });
      });
    return () => controller.abort();
  }, [url, playerId, supported]);

  if (!supported) return { kind: "loaded", seasonStats: null };
  return settled?.url === url ? settled.state : { kind: "loading" };
}

function SummaryCell({
  label,
  value,
  className,
}: {
  label: string;
  value: string | null;
  className: string;
}) {
  return (
    <div className={`rounded-xl border border-[#D5DDE5] bg-[#F6F8F7] px-3 py-2 ${className}`}>
      <dt className="text-[12px] font-semibold text-[#475569]">{label}</dt>
      <dd
        className={`mt-0.5 text-xs ${
          value === null
            ? "font-semibold text-[#475569]"
            : "font-mono font-extrabold tabular-nums text-[#0F172A]"
        }`}
      >
        {value ?? MISSING_VALUE}
      </dd>
    </div>
  );
}

function SeasonSummary({ stats }: { stats: PlayerSeasonStatsView }) {
  return (
    <dl className="mt-3 grid grid-cols-6 gap-2">
      <SummaryCell className="col-span-3" label="출전" value={`${stats.appearances}경기`} />
      <SummaryCell
        className="col-span-3"
        label="출전 시간"
        value={`${stats.minutes.toLocaleString("ko-KR")}분`}
      />
      <SummaryCell className="col-span-2" label="득점" value={String(stats.goals)} />
      <SummaryCell className="col-span-2" label="도움" value={String(stats.assists)} />
      <SummaryCell
        className="col-span-2"
        label="평균 평점"
        value={stats.rating === null ? null : stats.rating.toFixed(2)}
      />
    </dl>
  );
}

function RadarAxisTable({ axes }: { axes: readonly SeasonRadarAxisView[] }) {
  return (
    <table className="mt-3 w-full text-xs text-[#475569]">
      <thead>
        <tr className="border-b border-[#D5DDE5]">
          <th scope="col" className="py-1.5 text-left font-semibold">
            항목
          </th>
          <th scope="col" className="py-1.5 text-right font-semibold">
            기록
          </th>
          <th scope="col" className="w-20 py-1.5 text-right font-semibold">
            백분위
          </th>
        </tr>
      </thead>
      <tbody>
        {axes.map((axis) => (
          <tr key={axis.key} className="border-b border-[#EFF4F2] last:border-b-0">
            <th scope="row" className="py-1.5 text-left font-semibold">
              {axis.label}
            </th>
            {axis.valueText === null || axis.percentile === null ? (
              <td colSpan={2} className="py-1.5 text-right font-semibold">
                {MISSING_VALUE}
              </td>
            ) : (
              <>
                <td className="py-1.5 text-right font-semibold tabular-nums">
                  {axis.valueText}
                </td>
                <td className="py-1.5 text-right text-sm font-extrabold tabular-nums text-[#0F172A]">
                  {axis.percentile}
                </td>
              </>
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function SeasonRadar({ radar }: { radar: NonNullable<PlayerSeasonStatsView["radar"]> }) {
  const chartAxes = radar.axes.flatMap(({ key, label, percentile }) =>
    percentile === null ? [] : [{ key, label, percentile }]
  );
  return (
    <>
      <p className="mt-0.5 break-keep text-[12px] font-semibold text-[#475569]">
        {radar.poolLabel}
      </p>
      {radar.canDrawHexagon && (
        <div className="mt-3">
          <SeasonRadarChart title={RADAR_TITLE} axes={chartAxes} />
        </div>
      )}
      <RadarAxisTable axes={radar.axes} />
      <p className="mt-2 break-keep text-[12px] text-[#475569]">
        백분위 100에 가까울수록 비교군에서 우수합니다.
      </p>
    </>
  );
}

function RadarBlock({ stats }: { stats: PlayerSeasonStatsView }) {
  let content: ReactNode;
  if (stats.radarStatus === "INSUFFICIENT_MINUTES") {
    content = (
      <StatusLine>{`출전 시간 부족 (${stats.minutes}분 / ${RADAR_MIN_MINUTES}분)`}</StatusLine>
    );
  } else if (stats.radar === null) {
    content = <StatusLine>비교 정보 없음</StatusLine>;
  } else {
    content = <SeasonRadar radar={stats.radar} />;
  }
  return (
    <div className="mt-4 border-t border-[#EFF4F2] pt-3">
      <h4 className="text-xs font-extrabold text-[#0F172A]">{RADAR_TITLE}</h4>
      {content}
    </div>
  );
}

function StatusLine({ children }: { children: ReactNode }) {
  return <p className="mt-1 text-xs font-semibold text-[#475569]">{children}</p>;
}

/** Stored season totals and the six-axis radar of the player shown in the detail modal. */
export default function SeasonStatsSection({
  playerId,
  matchId,
}: {
  playerId: string;
  matchId: string;
}) {
  // The league of the match selects the row of a player who moved between leagues.
  const leagueId = useTradeStore(
    (s) => s.matches.find((match) => match.id === matchId)?.leagueId
  );
  const state = useSeasonStats(playerId, leagueId);
  const stats = state.kind === "loaded" ? state.seasonStats : null;

  return (
    <section
      aria-label="시즌 기록"
      className="rounded-2xl border border-[#D5DDE5] bg-white p-4 shadow-[0_2px_8px_rgba(15,23,42,0.05)]"
    >
      {state.kind === "loaded" && stats === null ? (
        <p className="text-xs font-semibold text-[#475569]">시즌 기록 정보 없음</p>
      ) : (
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="shrink-0 text-xs font-extrabold text-[#0F172A]">시즌 기록</h3>
          {stats && (
            <span className="min-w-0 truncate text-[12px] font-semibold tabular-nums text-[#475569]">
              {stats.leagueName} {stats.seasonLabel}
            </span>
          )}
        </div>
      )}
      {state.kind === "loading" && <StatusLine>불러오는 중</StatusLine>}
      {state.kind === "failed" && (
        <StatusLine>시즌 기록을 불러오지 못했습니다.</StatusLine>
      )}
      {stats && (
        <>
          <SeasonSummary stats={stats} />
          <RadarBlock stats={stats} />
        </>
      )}
    </section>
  );
}
