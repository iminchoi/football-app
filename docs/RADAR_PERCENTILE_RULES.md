# Player Radar Percentile Rules

Rules for the six-axis player radar (hexagon) in the player detail modal. Each axis is a
player's percentile against comparable players in the same league and season.

**Status: implemented.** The API-Football Pro plan is active (7,500 calls/day, 300/minute),
which serves the current season's `/players` data. An hourly job collects and stores the
statistics, and the player detail modal shows the stored season summary and radar. It never
shows estimated values.

| Part | Location |
|---|---|
| Calculation (pure) | `src/lib/radarPercentile.ts` |
| Collection and refresh | `src/lib/radarRefreshService.ts`, `src/lib/providers/ApiFootballProvider.ts` |
| Storage | `src/lib/repositories/playerSeasonStatsRepository.ts`, `scripts/migrations/2026-12-22-player-season-stats.sql` |
| Read API (stored data only) | `src/app/api/players/[id]/season-stats/route.ts`, `src/lib/playerSeasonStatsService.ts` |
| Player detail modal | `src/components/player/SeasonStatsSection.tsx`, `src/components/player/SeasonRadarChart.tsx`, `src/lib/radarGeometry.ts` (pure) |
| Schedule and manual runs | `src/app/api/cron/radar-refresh/route.ts`, `scripts/refreshRadarStats.ts` |

## 1. Constants

Named exports of `src/lib/radarPercentile.ts`, shared by the refresh job, tests, and the
UI. Values are starting points; change them here and in code together.

| Constant | Value | Purpose |
|---|---|---|
| `RADAR_MIN_MINUTES` | `450` | Minimum league minutes (5 full matches) for a player to enter a comparison pool or get a radar. Below this, per-90 values are too noisy. |
| `DETAILED_POSITION_MIN_STARTS` | `3` | Minimum lineup starts in the season before a detailed position is trusted. |
| `DETAILED_POSITION_MIN_SHARE` | `0.5` | The most frequent detailed position must cover at least this share of those starts. |
| `RADAR_SUBGROUP_MIN_POOL` | `30` | Minimum qualified players for a detailed-position pool; smaller pools fall back to the API position group. |
| `RADAR_REFRESH_INTERVAL_HOURS` | `24` | A league's snapshot is due for a refresh at this age. Snapshots are recomputed in a batch job, never on modal open. |
| `RADAR_MIN_REMAINING_QUOTA` | `1000` | Collection stops below this many remaining daily calls, which are left to live matches. |

Supported leagues (`RADAR_SUPPORTED_LEAGUES`, API-Football id): Premier League `39`,
La Liga `140`, Bundesliga `78`, Serie A `135`, Ligue 1 `61`, Eredivisie `88`,
Primeira Liga `94`, Championship `40`.

## 2. Data source

- Season statistics: `GET /players?league={id}&season={year}&page={n}` (paged), one row per
  player with `statistics[]` per team and competition. A player who changed clubs within
  the same league has several entries; sum the counts across entries for that league with
  `null` as 0. The club name and API position come from the entry with most minutes, the
  last one on a tie.
- Only the league the player's club competes in is used ("regular season"). Cups,
  continental competitions, and national-team matches are excluded.
- API season positions are coarse (`Goalkeeper`, `Defender`, `Midfielder`, `Attacker`);
  detailed positions come from stored lineups (section 4).
- Season-level `passes.accuracy` is a whole percentage (0-100), while the fixture-level
  field is an accurate-pass count (see `docs/MISTAKES.md`). Checked on 2026-12-22 against
  the Premier League 2026/27: for 279 players with 450+ minutes it matched accurate / total
  passes summed over the 160 finished fixtures within 3 points. Across several entries it
  is averaged by passes: `sum(total_i * accuracy_i) / sum(total_i)`, skipping entries with
  no passes or no accuracy.
- `games.rating` is a decimal string. Across several entries it is averaged by minutes,
  skipping entries with no minutes or no rating.
- `/leagues?id={id}` gives the current season in `seasons[]` (`current: true`) with
  `year`, `start`, and `end` (`YYYY-MM-DD`), confirmed on a real response.
- Other field names that differ from their meaning: `games.appearences` (provider's
  spelling), and `player.name` escapes apostrophes as `&apos;`.

## 3. Radar profiles and axes

Per-90 values are `value / minutes * 90`. Rates (save rate, pass completion, duel win
rate, shot accuracy) are stored as percentages (0-100). "Lower is better" axes are ranked
on the negated value so a higher percentile is always better.

| Profile (pool name) | Detailed positions | Axes |
|---|---|---|
| GK (`골키퍼`) | `GK` | Saves/90 (`goals.saves`), save rate (saves / (saves + `goals.conceded`)), conceded/90 (lower is better), pass completion, penalties saved (`penalty.saved`, season total), average rating (`games.rating`) |
| CB (`센터백`) | `CB` | Tackles/90 (`tackles.total`), interceptions/90 (`tackles.interceptions`), blocks/90 (`tackles.blocks`), duel win rate (`duels.won` / `duels.total`), pass completion, fouls committed/90 (`fouls.committed`, lower is better) |
| FB (`풀백`) | `LB`, `RB` | Tackles + interceptions/90, key passes/90 (`passes.key`), successful dribbles/90 (`dribbles.success`), duel win rate, pass completion, assists/90 (`goals.assists`) |
| CM (`중앙·수비형 미드필더`) | `DM`, `CM` | Passes/90 (`passes.total`), pass completion, key passes/90, tackles + interceptions/90, duel win rate, successful dribbles/90 |
| AM (`공격형 미드필더·윙어`) | `LAM`, `CAM`, `RAM`, `LW`, `RW` | Key passes/90, assists/90, successful dribbles/90, shots/90 (`shots.total`), goals/90 (`goals.total`), fouls drawn/90 (`fouls.drawn`) |
| ST (`스트라이커`) | `ST` | Goals/90, shots/90, shot accuracy (`shots.on` / `shots.total`), duel win rate, key passes/90, assists/90 |

Excluded on purpose: xG, touches, aerial vs ground duels, and progressive passes. API-Football
does not provide them, so no axis may approximate them.

## 4. Comparison pool

1. Start from players in the same league and season with at least `RADAR_MIN_MINUTES`.
2. Assign each player a detailed position from the starting lineups of every finished
   fixture of that league and season (`season_fixture_lineups`): the most frequent
   position, accepted only when the player has at least `DETAILED_POSITION_MIN_STARTS`
   starts and that position covers at least `DETAILED_POSITION_MIN_SHARE` of them. On a
   tie the earlier one in this order wins: `GK`, `CB`, `LB`, `RB`, `DM`, `CM`, `CAM`,
   `LAM`, `RAM`, `LW`, `RW`, `ST`.
3. If the player has a detailed position and that profile's pool (section 3 mapping) has at
   least `RADAR_SUBGROUP_MIN_POOL` qualified players, compare within that pool.
4. Otherwise fall back to the API position group (`Goalkeeper`, `Defender`, `Midfielder`,
   `Attacker`). The axes still follow the player's profile; only the pool widens. A player
   with no detailed position uses the default profile for the group: `GK`, `CB`, `CM`, `ST`.

Lineups come from `GET /fixtures?league={id}&season={year}&status=FT` for the finished
fixtures, then `GET /fixtures?ids={id-id-...}` in batches of 20 for those that lack a stored
lineup or record (section 7). A fixture without a published lineup is asked for again on the
next refresh.
Positions follow the formation grid (`normalizeApiFootballLineupList`); without a grid only
the goalkeeper is used, because the normalizer fills outfield positions by list order.

Known distortions:

- The grid rules label the wing-backs of a 3-4-2-1 as `CM`, so they get the CM profile
  (7 of 287 qualified Premier League players on 2026-12-22).
- A winger who switches sides may have no position at half of the starts. The player then
  gets the default profile of the API group (`ST` for `Attacker`, `CM` for `Midfielder`).
- A small pool (goalkeepers, often strikers) falls back to the API group, so a striker is
  then ranked against wingers too.

### Pool label (UI, Korean)

Always show which pool was used, under the radar title:

| Pool | Label |
|---|---|
| Detailed-position pool | `비교군: {리그명} {프로필 비교군 이름} ({N}명)` e.g. `비교군: 프리미어리그 센터백 (41명)` |
| Four-group fallback | `비교군: {리그명} {그룹명} 전체 ({N}명)` with group names `골키퍼`, `수비수`, `미드필더`, `공격수`, e.g. `비교군: 프리미어리그 수비수 전체 (148명)` |

Pool names are the profile names in section 3, not `getPositionFullLabel`, because a profile pool can mix positions (e.g. `LB` and `RB` in `풀백`).

## 5. Percentile calculation

- Percentile = `100 * (count below + 0.5 * count equal) / N`, rounded to an integer 0-100,
  where `N` is the pool size including the player. Ties (common for small counts such as
  penalties saved) share the mid-rank.
- A ratio axis with a zero denominator (e.g. no shots) has no value for that player; the
  player is left out of that axis's ranking.
- If any of the six axes has no value, do not draw the hexagon; list the available axes
  with `정보 없음` for the missing ones.
- A player below `RADAR_MIN_MINUTES` gets no radar; show `출전 시간 부족 ({분}분 / 450분)`.

## 6. Season labels

API-Football identifies a season by its start year (`season=2026`). The UI label depends on
whether the league's season crosses a calendar year:

- Cross-year leagues (most European leagues): `2026/27`.
- Calendar-year leagues (e.g. K League, J1 League, MLS, Brasileirão): `2026`.

Decide per league from the season's start and end dates in API-Football `/leagues`
(`seasons[].start`, `seasons[].end`): different years produce `YYYY/YY`, the same year
produces `YYYY`. Store the resolved label with the snapshot so the UI does no date logic.
Every radar, season summary, and career row uses this label instead of a hardcoded
`2026/2027`.

## 7. Storage and request budget

| Table | Row | Content |
|---|---|---|
| `player_season_stats` | `(player_id, api_league_id, season)` | Season totals, profile, pool label and size, and the value and percentile of each axis |
| `league_radar_runs` | league | Season, counts, and time of the last completed refresh |
| `season_fixture_lineups` | fixture | Starting positions (`starts_json`) and the fixture record (`record_json`); a fixture is requested again until it has both |

Players below `RADAR_MIN_MINUTES` keep their season totals with `radar_status =
INSUFFICIENT_MINUTES` and no radar. `PARTIAL` marks a player with an axis that has no value.

**Fixture records.** The lineup response also holds the result and the player statistics, so
`extractSeasonFixtureRecord` keeps kickoff, round, regular-time goals of both teams, and the
minutes, goals, and assists of everyone who played. Live pricing v3 sums them into its rates,
because `/players` can repeat a transferred player's season total under each club. A record is
stored only when it is complete: a score, both team ids, the kickoff, the round, and at least
seven players with minutes per team. Otherwise the fixture is asked for again on every daily
refresh, one call per 20 such fixtures; seasons 2022 to 2025 have none in 11,813. A new
response that lacks one part never removes the stored one.

**Refresh.** `/api/cron/radar-refresh` runs hourly and refreshes at most one league. A
league is due when it was never refreshed or is at least `RADAR_REFRESH_INTERVAL_HOURS`
old; due leagues are tried from most to least overdue until one is refreshed. Eight
leagues therefore stay about a day old. A league that fails to be collected or stored is
logged, listed in `failedLeagueIds`, and followed by the next due one. No failure state is
stored, so it stays most overdue and is tried first again without blocking the others. A
failure to read storage ends the run at once, reaching the quota floor ends it as skipped,
and the run fails when every due league failed. `?league={id}` or
`scripts/refreshRadarStats.ts --league={id}` refreshes only that league, regardless of its
age.

**All or nothing.** The job collects the season, missing lineups, and every player page in
memory, then replaces the league's season in one transaction. A failed call, an unusable
response, or a quota stop leaves the previous snapshot untouched. A page count that is not
a non-negative integer is unusable. A player page after the first is unusable when it has
no items or reports fewer total pages than the page before it; a growing page count is
followed. The first page is unusable when it has items but reports fewer than one page, or
has none but reports more than one. An empty first page that reports 0 or 1 pages is
rejected only when the season has finished fixtures.

**Budget.** Before each call the job checks the last `x-ratelimit-requests-remaining` and
stops below `RADAR_MIN_REMAINING_QUOTA`. The first Premier League load (2026-12-22, 556
players, 160 fixtures) took 38 calls: season 1, fixture list 1, lineups 8, player pages 28.
Later refreshes only request newly finished fixtures and those without a lineup or record.

**Transferred players.** A player who moved between leagues has one row per league. Pass
the player's current league to `findLatestForPlayer`: its latest season wins. Without a row
there, the latest season wins, then the row with most minutes.
`GET /api/players/[id]/season-stats?leagueId={canonical id}` takes the league of the match
the player is shown in. A value outside `RADAR_SUPPORTED_LEAGUES` (cups, national teams,
unknown ids) is ignored, so the same order applies as without the parameter.
