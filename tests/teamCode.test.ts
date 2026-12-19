import test from "node:test";
import assert from "node:assert/strict";
import { deriveTeamCode, getTeamCode } from "../src/lib/teamCode.ts";

test("known clubs use their league codes regardless of the provider shortName", () => {
  assert.equal(getTeamCode({ name: "Manchester City", shortName: "MAN" }), "MCI");
  assert.equal(getTeamCode({ name: "Manchester United", shortName: "MAN" }), "MUN");
  assert.equal(getTeamCode({ name: "Nottingham Forest", shortName: "NOT" }), "NFO");
  assert.equal(getTeamCode({ name: "Brighton & Hove Albion", shortName: "BRI" }), "BHA");
  assert.equal(getTeamCode({ name: "West Ham United", shortName: "WES" }), "WHU");
  assert.equal(getTeamCode({ name: "AFC Bournemouth", shortName: "AFC" }), "BOU");
  assert.equal(getTeamCode({ name: "Bayer Leverkusen", shortName: "BAY" }), "B04");
  assert.equal(getTeamCode({ name: "Eintracht Frankfurt", shortName: "EIN" }), "SGE");
});

test("Korean names and nicknames resolve through the club registry", () => {
  assert.equal(getTeamCode({ name: "맨시티", shortName: "" }), "MCI");
  assert.equal(getTeamCode({ name: "대한민국", shortName: "" }), "KOR");
  assert.equal(getTeamCode({ name: "South Korea", shortName: "SOU" }), "KOR");
});

test("unlisted teams keep a code-like provider shortName, else follow the naming rule", () => {
  assert.equal(getTeamCode({ name: "Bristol City", shortName: "BRC" }), "BRC");
  assert.equal(getTeamCode({ name: "Bristol City", shortName: "" }), "BRI");
  assert.equal(deriveTeamCode("Real Zaragoza"), "RZA");
  assert.equal(deriveTeamCode("FC Twente"), "TWE");
  assert.equal(deriveTeamCode("Exeter City FC"), "EXE");
});
