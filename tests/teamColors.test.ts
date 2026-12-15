import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  areTeamColorsClashing,
  computePerceptualColorDistance,
  getTeamBadgeStyle,
  isLightTeamColor,
  lookupClubColorSpec,
  resolveClubPrimaryColor,
  resolveMatchTeamColors,
} from "../src/lib/teamColors.ts";
import { normalizeApiFootballFixture } from "../src/lib/providers/ApiFootballProvider.ts";

describe("teamColors master registry & automatic away-kit clash resolution", () => {
  it("resolves VfB Stuttgart vs Union Berlin to authentic Stuttgart red and Union Berlin away gold (no identical fallback blue)", () => {
    const resolved = resolveMatchTeamColors(
      { id: 172, name: "VfB Stuttgart", shortName: "VFB" },
      { id: 182, name: "Union Berlin", shortName: "UNI" }
    );

    assert.equal(resolved.homeColor, "#E32219");
    assert.equal(resolved.awayColor, "#EAB308");
    assert.equal(resolved.awayUsedAlternate, true);
    assert.equal(
      areTeamColorsClashing(resolved.homeColor, resolved.awayColor),
      false
    );
  });

  it("keeps authentic primary colors when home and away clubs do not clash", () => {
    const newArs = resolveMatchTeamColors(
      { id: "new", name: "Newcastle", shortName: "NEW" },
      { id: "ars", name: "Arsenal", shortName: "ARS" }
    );
    assert.equal(newArs.homeColor, "#241F20");
    assert.equal(newArs.awayColor, "#EF0107");
    assert.equal(newArs.awayUsedAlternate, false);

    const psgBar = resolveMatchTeamColors(
      { id: "psg", name: "파리 생제르맹", shortName: "PSG" },
      { id: "bar", name: "바르셀로나", shortName: "BAR" }
    );
    assert.equal(psgBar.homeColor, "#004170");
    assert.equal(psgBar.awayColor, "#A50044");
    assert.equal(psgBar.awayUsedAlternate, false);
  });

  it("switches away team to its authentic away kit on red/red, blue/blue, and dark/dark clashes", () => {
    const arsLiv = resolveMatchTeamColors(
      { name: "Arsenal", shortName: "ARS" },
      { name: "Liverpool", shortName: "LIV" }
    );
    assert.equal(arsLiv.homeColor, "#EF0107");
    assert.equal(arsLiv.awayColor, "#0F766E");
    assert.equal(arsLiv.awayUsedAlternate, true);

    const cheEve = resolveMatchTeamColors(
      { name: "Chelsea", shortName: "CHE" },
      { name: "Everton", shortName: "EVE" }
    );
    assert.equal(cheEve.homeColor, "#034694");
    assert.equal(cheEve.awayColor, "#18181B");
    assert.equal(cheEve.awayUsedAlternate, true);

    const juvNew = resolveMatchTeamColors(
      { name: "Juventus", shortName: "JUV" },
      { name: "Newcastle United", shortName: "NEW" }
    );
    assert.equal(juvNew.homeColor, "#18181B");
    assert.equal(juvNew.awayColor, "#007A4D");
    assert.equal(juvNew.awayUsedAlternate, true);

    const korEsp = resolveMatchTeamColors(
      { name: "대한민국", shortName: "KOR" },
      { name: "스페인", shortName: "ESP" }
    );
    assert.equal(korEsp.homeColor, "#E6002D");
    assert.equal(korEsp.awayColor, "#FACC15");
    assert.equal(korEsp.awayUsedAlternate, true);
  });

  it("handles Korean names, diacritics, and official prefixes accurately", () => {
    assert.equal(lookupClubColorSpec({ name: "1. FC Union Berlin" })?.primary, "#D4011D");
    assert.equal(lookupClubColorSpec({ name: "FC Bayern München" })?.primary, "#DC052D");
    assert.equal(lookupClubColorSpec({ name: "토트넘 홋스퍼" })?.primary, "#132257");
    assert.equal(lookupClubColorSpec({ name: "Borussia Mönchengladbach" })?.primary, "#18181B");
    assert.equal(resolveClubPrimaryColor({ name: "Borussia Dortmund" }), "#FDE100");
  });

  it("provides dark readable ink and border on light kits (yellow/sky/white) and white ink on dark kits", () => {
    assert.equal(isLightTeamColor("#FDE100"), true);
    assert.equal(isLightTeamColor("#EAB308"), true);
    assert.equal(isLightTeamColor("#87D8F7"), true);
    assert.equal(isLightTeamColor("#EF0107"), false);
    assert.equal(isLightTeamColor("#132257"), false);

    const bvbStyle = getTeamBadgeStyle("#FDE100");
    assert.equal(bvbStyle.backgroundColor, "#FDE100");
    assert.equal(bvbStyle.color, "#0F172A");
    assert.ok(bvbStyle.borderColor);

    const arsStyle = getTeamBadgeStyle("#EF0107");
    assert.equal(arsStyle.backgroundColor, "#EF0107");
    assert.equal(arsStyle.color, "#FFFFFF");
    assert.equal(arsStyle.borderColor, undefined);
  });

  it("guarantees non-clashing distinct colors even for unknown clubs with colliding IDs", () => {
    const unknownClash = resolveMatchTeamColors(
      { id: 172, name: "Unknown Alpha FC", shortName: "UAL" },
      { id: 182, name: "Unknown Alpha FC", shortName: "UAL" }
    );
    assert.notEqual(unknownClash.homeColor, unknownClash.awayColor);
    assert.equal(
      areTeamColorsClashing(unknownClash.homeColor, unknownClash.awayColor),
      false
    );
    assert.ok(
      computePerceptualColorDistance(
        unknownClash.homeColor,
        unknownClash.awayColor
      ) >= 165
    );
  });

  it("wires authentic clash-resolved colors directly into normalizeApiFootballFixture", () => {
    const match = normalizeApiFootballFixture({
      fixture: {
        id: 1388500,
        date: "2026-12-12T14:30:00+00:00",
        status: { short: "NS", long: "Not Started", elapsed: null },
      },
      league: { id: 78, name: "Bundesliga", country: "Germany" },
      teams: {
        home: { id: 172, name: "VfB Stuttgart" },
        away: { id: 182, name: "Union Berlin" },
      },
      goals: { home: null, away: null },
    });

    assert.equal(match.homeTeam.color, "#E32219");
    assert.equal(match.awayTeam.color, "#EAB308");
    assert.notEqual(match.homeTeam.color, match.awayTeam.color);
  });

  it("blocks substring collisions on similarly named / reserve clubs while matching Brentford Korean spellings and affix-stripped clubs", () => {
    // Negative tests: must NOT match another club by shared city/word substring
    for (const nonMatchingName of [
      "Ulsan Citizen",
      "Daejeon Korail",
      "Schalke 04 II",
      "Inter Miami",
      "Sporting Gijon",
      "Real Madrid Castilla",
      "Hull United",
      "Stoke Rovers",
    ]) {
      assert.equal(
        lookupClubColorSpec({ name: nonMatchingName }),
        null,
        `"${nonMatchingName}" must not falsely match another club's color`
      );
    }

    // Positive tests: exact & affix-stripped club names + Brentford spellings
    assert.equal(lookupClubColorSpec({ name: "1. FC Schalke 04" })?.primary, "#004D9D");
    assert.equal(lookupClubColorSpec({ name: "울산 HD" })?.primary, "#004EA2");
    assert.equal(lookupClubColorSpec({ name: "대전 하나 시티즌" })?.primary, "#00664F");
    assert.equal(lookupClubColorSpec({ name: "브렌트퍼드" })?.primary, "#D20000");
    assert.equal(lookupClubColorSpec({ name: "브렌트포드" })?.primary, "#D20000");
  });
});
