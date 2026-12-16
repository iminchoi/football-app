# Player Radar Percentile Rules

Rules for the six-axis player radar (hexagon) in the player detail modal. Each axis is a
player's percentile against comparable players in the same league and season.

**Status: not implemented.** The radar needs league-wide season statistics from
API-Football `/players`, and the free plan only serves seasons 2022-2024 (checked
2026-12-16: `"Free plans do not have access to this season, try from 2022 to 2024."`).
Until a paid plan is active, the modal shows no radar; it never shows estimated values.

## 1. Constants

Implement these as named exports in one module (e.g. `src/lib/radarPercentile.ts`) so
tests and the UI share them. Values are starting points; change them here and in code
together.

| Constant | Value | Purpose |
|---|---|---|
| `RADAR_MIN_MINUTES` | `450` | Minimum league minutes (5 full matches) for a player to enter a comparison pool or get a radar. Below this, per-90 values are too noisy. |
| `DETAILED_POSITION_MIN_STARTS` | `3` | Minimum stored lineup starts in the season before a detailed position is trusted. |
| `DETAILED_POSITION_MIN_SHARE` | `0.5` | The most frequent detailed position must cover at least this share of those starts. |
| `RADAR_SUBGROUP_MIN_POOL` | `30` | Minimum qualified players for a detailed-position pool; smaller pools fall back to the API position group. |
| `RADAR_REFRESH_INTERVAL_HOURS` | `24` | Percentile snapshots are recomputed once per day in a batch job, never on modal open. |

## 2. Data source

- Season statistics: `GET /players?league={id}&season={year}&page={n}` (paged), one row per
  player with `statistics[]` per team and competition. A player who changed clubs within
  the same league has several entries; sum the counts across entries for that league.
- Only the league the player's club competes in is used ("regular season"). Cups,
  continental competitions, and national-team matches are excluded.
- API season positions are coarse (`Goalkeeper`, `Defender`, `Midfielder`, `Attacker`);
  detailed positions come from stored lineups (section 4).
- Season-level `passes.accuracy` must be checked against a real response before use. The
  fixture-level field is an accurate-pass count, not a percentage (see
  `docs/MISTAKES.md`); the season-level field may differ. Pass completion below is
  defined as accurate passes / total passes once the unit is confirmed.

## 3. Radar profiles and axes

Per-90 values are `value / minutes * 90`. "Lower is better" axes are ranked on the
negated value so a higher percentile is always better.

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
2. Assign each player a detailed position from stored lineups for that league and season:
   the most frequent position, accepted only when the player has at least
   `DETAILED_POSITION_MIN_STARTS` starts and that position covers at least
   `DETAILED_POSITION_MIN_SHARE` of them.
3. If the player has a detailed position and that profile's pool (section 3 mapping) has at
   least `RADAR_SUBGROUP_MIN_POOL` qualified players, compare within that pool.
4. Otherwise fall back to the API position group (`Goalkeeper`, `Defender`, `Midfielder`,
   `Attacker`). The axes still follow the player's profile; only the pool widens. A player
   with no detailed position uses the default profile for the group: `GK`, `CB`, `CM`, `ST`.

Known distortion: stored lineups exist only for fixtures the app has fetched, so most
players fall back to the four groups. A centre-back then competes with attacking
full-backs, and a defensive midfielder with attacking midfielders.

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
(`seasons[].start`, `seasons[].end`; field names must be checked against a real response
first): different years produce `YYYY/YY`, the same year produces `YYYY`. Store the
resolved label with the snapshot so the UI does no date logic. Every radar, season
summary, and career row uses this label instead of a hardcoded `2026/2027`.

## 7. Storage and request budget

- Store one snapshot per league, season, and pool with the percentile per player and axis,
  plus the pool label and `computedAt`. The modal reads snapshots only.
- A league of about 500 to 800 listed players at 20 players per page costs roughly 25 to 40
  calls per refresh (estimate; check `paging.total` on a real response). Schedule refreshes
  per league after each matchday rather than for every league daily if the plan's daily
  quota is tight.
