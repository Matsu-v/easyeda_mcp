import { describe, expect, it } from "vitest";
import { verifyProperties } from "./writeVerification.js";

describe("verifyProperties", () => {
  it("treats rotations that differ by whole turns as equal", () => {
    expect(() => verifyProperties({ rotation: 270, x: 10 }, { rotation: -90, x: 10 })).not.toThrow();
    expect(() => verifyProperties({ rotation: 0 }, { rotation: 360 })).not.toThrow();
    expect(() => verifyProperties({ rotation: 359.9999999 }, { rotation: 0 })).not.toThrow();
  });

  it("still reports a different rotation or other field", () => {
    expect(() => verifyProperties({ rotation: 180 }, { rotation: -90 })).toThrow(/mismatch for rotation/);
    expect(() => verifyProperties({ rotation: 270, x: 11 }, { rotation: -90, x: 10 })).toThrow(/mismatch for x/);
  });
});
