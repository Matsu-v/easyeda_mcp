import { apiError } from "../helpers.js";

/** Compare only requested properties, including nested geometry, against fresh SDK state. */
export function verifyProperties(actual: object, expected: object): void {
  const equal = (a: unknown, b: unknown): boolean => {
    if (typeof a === "number" && typeof b === "number") return Number.isFinite(a) && Math.abs(a - b) <= 1e-6;
    if (Array.isArray(b)) return Array.isArray(a) && a.length === b.length && b.every((v, i) => equal(a[i], v));
    if (b && typeof b === "object")
      return (
        !!a && typeof a === "object" && Object.entries(b).every(([k, v]) => equal((a as Record<string, unknown>)[k], v))
      );
    return a === b;
  };
  /** Rotations are angles: EasyEDA reads -90 back as 270. */
  const sameAngle = (a: unknown, b: unknown): boolean => {
    if (typeof a !== "number" || typeof b !== "number" || !Number.isFinite(a) || !Number.isFinite(b)) return false;
    const diff = (((a - b) % 360) + 360) % 360;
    return diff <= 1e-6 || 360 - diff <= 1e-6;
  };
  for (const [key, value] of Object.entries(expected)) {
    const current = (actual as Record<string, unknown>)[key];
    if (key === "rotation" && sameAngle(current, value)) continue;
    if (value !== undefined && !equal(current, value)) {
      throw apiError(
        "write_readback_unknown",
        `Write readback mismatch for ${key}. Inspect the document before retrying.`
      );
    }
  }
}
