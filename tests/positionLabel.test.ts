import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  getPositionKoreanFullLabel,
  getPositionKoreanLabel,
} from "../src/lib/positionLabel.ts";

describe("position Korean labels", () => {
  it("maps each detailed code to one short and one full label", () => {
    assert.equal(getPositionKoreanLabel("LAM"), "좌공미");
    assert.equal(getPositionKoreanFullLabel("LAM"), "왼쪽 공격형 미드필더");
    assert.equal(getPositionKoreanLabel("RB"), "우풀백");
    assert.equal(getPositionKoreanFullLabel("RB"), "오른쪽 풀백");
    assert.equal(getPositionKoreanLabel("ST"), "최전방");
    assert.equal(getPositionKoreanFullLabel("ST"), "스트라이커");
    assert.equal(getPositionKoreanFullLabel("CF"), "센터포워드");
  });

  it("gives side variants of one role the same label", () => {
    for (const code of ["DM", "CDM", "LDM", "RDM"]) {
      assert.equal(getPositionKoreanLabel(code), "수미");
    }
    for (const code of ["CB", "LCB", "RCB"]) {
      assert.equal(getPositionKoreanFullLabel(code), "센터백");
    }
  });

  it("normalizes case and whitespace", () => {
    assert.equal(getPositionKoreanLabel(" lw "), "좌윙");
  });

  it("falls back to the position line for unknown or missing codes", () => {
    assert.equal(getPositionKoreanLabel(undefined), "미드필더");
    assert.equal(getPositionKoreanLabel("Goalkeeper"), "골키퍼");
    assert.equal(getPositionKoreanFullLabel("Defender"), "수비수");
  });
});
