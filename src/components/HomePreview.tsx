import { Search, Trophy } from "lucide-react";
import { INITIAL_MATCHES } from "@/data/dummyData";
import {
  isApiBackedMatch,
  resolveFetchedMatchesForDate,
  resolveMatchClock,
  resolveMatchScore,
  resolveSyncedMatch,
  stampProviderClock,
} from "@/lib/matchSync";
import { DEFAULT_EXPANDED_MATCH_IDS } from "@/store/slices/marketSlice";
import type { TodayMatchesSeed } from "@/store/slices/types";
import {
  LeagueGroupHeader,
  NoMatchesForDateState,
  MATCH_CARD_EXPANDED_BODY_CLASS,
  MATCH_CARD_SUMMARY_CLASS,
  MatchCardHeader,
  MatchDateNavBar,
  MatchesGuideBanner,
  MatchesStatusMessage,
  formatKoreanDateLabel,
  groupMatchesByLeague,
  matchCardFrameClass,
} from "@/components/matches/MatchListParts";
import { filterDisplayableMatches } from "@/lib/matchDisplayFilter";
import { TeamNameFitGroup } from "@/components/matches/TeamNameFit";

/**
 * Read-only first screen drawn on the server from today's seed: header shell,
 * date bar, guide banner, and the league-grouped match cards. `HomeClient` shows
 * it until the app mounts, so the list is visible as soon as the HTML arrives.
 *
 * It reads nothing from the browser store (account, holdings, prices), so it
 * draws what a first visit shows: the matches tab with the default expanded
 * cards, whose lineup and price area is a placeholder of similar height.
 */

const PREVIEW_NAV_TABS = ["경기 일정", "시세/차트", "스쿼드 피드", "마이 포트폴리오"];

/**
 * Inner height of an expanded card's body (formation or key players), so the
 * cards below do not jump when the real body replaces it. Measured on the demo
 * fixtures at 375, 768, 1024, and 1440px wide; the formation scales with width.
 */
const EXPANDED_PITCH_PLACEHOLDER_CLASS =
  "h-[1312px] sm:h-[1174px] lg:h-[1239px] xl:h-[1063px]";
const EXPANDED_KEY_PLAYERS_PLACEHOLDER_CLASS = "h-[354px] sm:h-[312px]";

/** First-load matches tab opens the formation inline for this demo fixture. */
const INLINE_PITCH_MATCH_ID = "m-new-ars";

interface HomePreviewProps {
  seed: TodayMatchesSeed;
}

export default function HomePreview({ seed }: HomePreviewProps) {
  // Same resolution the client applies to a seed (`commitTodayMatches` and
  // `MatchesTabView`), against the initial store matches.
  const nowMs = Date.now();
  const matches = resolveFetchedMatchesForDate({
    source: seed.source,
    matches: seed.matches,
    fallbackMatches: INITIAL_MATCHES,
    fixturePool: INITIAL_MATCHES,
    requestedDateStr: seed.date,
    todayStr: seed.date,
  }).map((m) =>
    resolveSyncedMatch(
      isApiBackedMatch(m) ? stampProviderClock(m, undefined, nowMs) : m,
      INITIAL_MATCHES,
      seed.date
    )
  );
  const displayableMatches = filterDisplayableMatches(matches);

  const clocks = new Map(
    displayableMatches.map((m) => [m.id, resolveMatchClock(m)])
  );
  const allFinished =
    displayableMatches.length > 0 &&
    displayableMatches.every((m) => clocks.get(m.id)?.isFinished);
  const allUpcoming =
    displayableMatches.length > 0 &&
    displayableMatches.every((m) => clocks.get(m.id)?.isUpcoming);
  const statusMessage =
    seed.source === "FOOTBALL_DATA_API" || seed.source === "API_FOOTBALL"
      ? null
      : seed.message ?? null;
  const expandedIds = new Set(DEFAULT_EXPANDED_MATCH_IDS);
  const { badge, mainText } = formatKoreanDateLabel(seed.date, seed.date);

  return (
    <div
      aria-busy="true"
      className="min-h-screen w-full bg-[#F6F8F7] text-[#0F172A]"
    >
      <header className="sticky top-0 z-30 h-16 border-b border-[#D5DDE5] bg-[#FFFFFF]/95 backdrop-blur-sm">
        <div className="mx-auto flex h-full w-full max-w-[1440px] 2xl:max-w-[1600px] items-center justify-between gap-2 xl:gap-3 px-3 sm:px-4 lg:px-5">
          <div className="flex items-center gap-3 xl:gap-5 min-w-0">
            <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
              <div className="flex h-8 w-8 sm:h-9 sm:w-9 shrink-0 items-center justify-center rounded-xl bg-[#00985F] text-white font-black text-sm tracking-tighter shadow-sm">
                PT
              </div>
              <span className="text-[16px] sm:text-[18px] font-black tracking-tight text-[#0F172A] whitespace-nowrap">
                Pitch<span className="text-[#00985F]">Trade</span>
              </span>
              {/* Badge of the demo market at its starting value. */}
              {displayableMatches.some((m) => !isApiBackedMatch(m)) && (
                <span className="hidden sm:inline-flex">
                  <span className="ml-0.5 inline-flex items-center gap-1.5 rounded-full bg-[#ECFDF5] px-2.5 py-0.5 text-[12px] font-bold text-[#007A4D] border border-[#6EE7B7] tabular-nums shrink-0">
                    <span className="h-1.5 w-1.5 rounded-full bg-[#00985F]" />
                    5s
                  </span>
                </span>
              )}
            </div>
            <nav className="hidden lg:flex items-center gap-1 shrink-0">
              {PREVIEW_NAV_TABS.map((label, index) => (
                <span
                  key={label}
                  className={`whitespace-nowrap rounded-xl px-2.5 xl:px-3.5 py-2 text-[13px] xl:text-[14px] ${
                    index === 0
                      ? "bg-[#ECFDF5] font-extrabold text-[#007A4D] border border-[#6EE7B7]"
                      : "font-bold text-[#475569] border border-transparent"
                  }`}
                >
                  {label}
                </span>
              ))}
            </nav>
          </div>
          <div className="relative hidden sm:block w-44 md:w-52 lg:w-36 xl:w-52 2xl:w-64">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#475569]" />
            <div className="flex h-9 xl:h-10 w-full items-center rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] pl-9 text-[13px] font-semibold text-[#475569]">
              선수명, 구단명 검색
            </div>
          </div>
        </div>
      </header>

      <div className="mx-auto flex w-full max-w-[1440px] 2xl:max-w-[1600px]">
        <main className="min-w-0 flex-1 pb-20 lg:pb-8">
          <div className="pb-6">
            <MatchDateNavBar badge={badge} mainText={mainText} isLoading={false} />

            <div className="mx-4 mt-3.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate text-[12px] font-bold text-[#475569]">
                  친구와 같은 포인트로 실시간 승부
                </span>
                <span className="inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border border-[#6EE7B7] bg-[#ECFDF5] px-3 text-[12px] font-extrabold text-[#007A4D]">
                  <Trophy className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>친구 리그</span>
                </span>
              </div>
              <MatchesGuideBanner
                allFinished={allFinished}
                allUpcoming={allUpcoming}
                dataSource={seed.source}
              />
              {statusMessage && <MatchesStatusMessage message={statusMessage} />}
            </div>

            {displayableMatches.length === 0 && <NoMatchesForDateState dateStr={seed.date} />}
            <TeamNameFitGroup>
              <div className="mt-4 space-y-6 px-4">
                {groupMatchesByLeague(displayableMatches).map((group) => (
                  <section key={group.leagueId} className="space-y-3">
                    <LeagueGroupHeader group={group} />
                    <div className="grid grid-cols-1 xl:grid-cols-2 gap-3.5 items-start">
                      {group.items.map((match) => {
                        const clock = clocks.get(match.id) ?? resolveMatchClock(match);
                        const isExpanded = expandedIds.has(match.id);
                        const showsPitch =
                          clock.isUpcoming || match.id === INLINE_PITCH_MATCH_ID;
                        return (
                          <div
                            key={match.id}
                            className={isExpanded ? "xl:col-span-2" : ""}
                          >
                            <div className={matchCardFrameClass(isExpanded)}>
                              <div className={MATCH_CARD_SUMMARY_CLASS}>
                                <MatchCardHeader
                                  match={match}
                                  clock={clock}
                                  score={resolveMatchScore(match)}
                                  isExpanded={isExpanded}
                                />
                              </div>
                              {isExpanded && (
                                <div className={MATCH_CARD_EXPANDED_BODY_CLASS}>
                                  <div
                                    className={`animate-pulse rounded-xl border border-[#D5DDE5] bg-[#EFF4F2] ${
                                      showsPitch
                                        ? EXPANDED_PITCH_PLACEHOLDER_CLASS
                                        : EXPANDED_KEY_PLAYERS_PLACEHOLDER_CLASS
                                    }`}
                                  />
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                ))}
              </div>
            </TeamNameFitGroup>
          </div>
        </main>

        {/* Space of the desktop quick rail (`RightQuickRail`). */}
        <div className="hidden lg:flex shrink-0 sticky top-[64px] h-[calc(100vh-64px)]">
          <div className="w-[72px] border-l border-[#D5DDE5] bg-[#FFFFFF]" />
        </div>
      </div>
    </div>
  );
}
