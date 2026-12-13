import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  getPositionCode,
  getPositionFullLabel,
  getPositionLineBadgeClass,
} from "../src/lib/positionLabel.ts";

describe("position labels", () => {
  it("maps each detailed position to a standard code and a Korean full label", () => {
    assert.equal(getPositionCode("LAM"), "LAM");
    assert.equal(getPositionFullLabel("LAM"), "왼쪽 공격형 미드필더");
    assert.equal(getPositionCode("RB"), "RB");
    assert.equal(getPositionFullLabel("RB"), "오른쪽 풀백");
    assert.equal(getPositionCode("ST"), "ST");
    assert.equal(getPositionFullLabel("ST"), "스트라이커");
    assert.equal(getPositionCode("AM"), "CAM");
    assert.equal(getPositionFullLabel("CF"), "센터포워드");
  });

  it("collapses side variants of a central role to one code", () => {
    for (const code of ["DM", "CDM", "LDM", "RDM"]) {
      assert.equal(getPositionCode(code), "CDM");
    }
    for (const code of ["CB", "LCB", "RCB"]) {
      assert.equal(getPositionCode(code), "CB");
    }
    assert.equal(getPositionCode("LS"), "ST");
  });

  it("normalizes case and whitespace", () => {
    assert.equal(getPositionCode(" lw "), "LW");
  });

  it("falls back to the position line for unknown or missing codes", () => {
    assert.equal(getPositionCode(undefined), "MF");
    assert.equal(getPositionCode("Goalkeeper"), "GK");
    assert.equal(getPositionFullLabel("Defender"), "수비수");
  });

  it("colors badges by position line without using price green or red", () => {
    assert.match(getPositionLineBadgeClass("GK"), /amber/);
    assert.match(getPositionLineBadgeClass("LB"), /sky/);
    assert.match(getPositionLineBadgeClass("CDM"), /indigo/);
    assert.match(getPositionLineBadgeClass("ST"), /orange/);
  });
});
