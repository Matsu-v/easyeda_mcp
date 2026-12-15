import { describe, expect, it } from "vitest";
import {
  CLEARANCE_NOT_APPLIED,
  assertZoneOutline,
  buildModifyPlan,
  canvasRefusal,
  copperLayerName,
  parseCreateOptions,
  parseZoneKind,
  pointsToPolygonSource,
  polygonObjectSource,
  polygonSourceToPoints,
  resolveCopperLayer,
  resolveZoneFill,
  tryResolveCopperLayer
} from "./pcbCopperPour.js";

const parsePointList = (raw: unknown) =>
  Array.isArray(raw) ? (raw as Array<{ x: number; y: number }>).map((p) => ({ x: p.x, y: p.y })) : [];

describe("pcbCopperPour helpers", () => {
  describe("copper layers", () => {
    it("maps names and ids onto EPCB_LayerId copper layers", () => {
      expect(resolveCopperLayer(undefined)).toBe(1);
      expect(resolveCopperLayer(1)).toBe(1);
      expect(resolveCopperLayer("TopLayer")).toBe(1);
      expect(resolveCopperLayer("bottom")).toBe(2);
      expect(resolveCopperLayer("B.Cu")).toBe(2);
      expect(resolveCopperLayer("Inner1")).toBe(15);
      expect(resolveCopperLayer("inner 2")).toBe(16);
      expect(resolveCopperLayer("In4.Cu")).toBe(18);
      expect(resolveCopperLayer("17")).toBe(17);
      expect(resolveCopperLayer(44)).toBe(44);
    });

    it("rejects non-copper layers", () => {
      expect(() => resolveCopperLayer(3)).toThrow(/not a copper layer/);
      expect(() => resolveCopperLayer("AllLayers")).toThrow(/not a copper layer/);
      expect(() => resolveCopperLayer(45)).toThrow(/not a copper layer/);
      expect(tryResolveCopperLayer("TopSilkscreen")).toBeUndefined();
    });

    it("names copper layers", () => {
      expect(copperLayerName(1)).toBe("TopLayer");
      expect(copperLayerName(2)).toBe("BottomLayer");
      expect(copperLayerName(15)).toBe("Inner1");
      expect(copperLayerName(18)).toBe("Inner4");
      expect(copperLayerName(3)).toBeUndefined();
    });
  });

  describe("fill types", () => {
    it("maps fillType onto EPCB_PrimitivePourFillMethod or a static fill", () => {
      expect(resolveZoneFill(undefined)).toEqual({ kind: "pour", pourFillMethod: "solid" });
      expect(resolveZoneFill("solid")).toEqual({ kind: "pour", pourFillMethod: "solid" });
      expect(resolveZoneFill("grid")).toEqual({ kind: "pour", pourFillMethod: "90grid" });
      expect(resolveZoneFill("hatched")).toEqual({ kind: "pour", pourFillMethod: "90grid" });
      expect(resolveZoneFill("45grid")).toEqual({ kind: "pour", pourFillMethod: "45grid" });
      expect(resolveZoneFill("Hatch 45")).toEqual({ kind: "pour", pourFillMethod: "45grid" });
      expect(resolveZoneFill("fill")).toEqual({ kind: "fill", fillMode: 0 });
    });

    it("rejects 'none' and unknown values", () => {
      expect(() => resolveZoneFill("none")).toThrow(/always filled/);
      expect(() => resolveZoneFill("checkerboard")).toThrow(/Unknown fillType/);
    });

    it("takes an explicit kind", () => {
      expect(parseZoneKind(undefined)).toBeUndefined();
      expect(parseZoneKind("fill")).toBe("fill");
      expect(parseZoneKind("Static Fill")).toBe("fill");
      expect(parseZoneKind("pour")).toBe("pour");
      expect(() => parseZoneKind("plane")).toThrow(/Unknown copper zone kind/);
      expect(resolveZoneFill(undefined, "fill")).toEqual({ kind: "fill", fillMode: 0 });
      expect(resolveZoneFill("solid", "fill")).toEqual({ kind: "fill", fillMode: 0 });
      expect(() => resolveZoneFill("90grid", "fill")).toThrow(/always solid/);
      expect(resolveZoneFill("45grid", "pour")).toEqual({ kind: "pour", pourFillMethod: "45grid" });
      expect(() => resolveZoneFill("fill", "pour")).toThrow(/conflicts with kind 'pour'/);
    });
  });

  describe("canvas refusals", () => {
    it("explains the hidden canvas error of pro-api 0.3.99", () => {
      const err = canvasRefusal(
        "pcb_PrimitivePour.create",
        { kind: "pour", net: "12V", layer: 17, layerLabel: "Inner3 (layer 17)" },
        new TypeError("Cannot read properties of undefined (reading 'primitiveId')")
      ) as Error & { code: string; details: Record<string, unknown> };
      expect(err.code).toBe("create_failed");
      expect(err.message).toMatch(/canvas refused pcb_PrimitivePour\.create/);
      expect(err.message).toMatch(/developer console/);
      expect(err.message).toMatch(/net '12V'/);
      expect(err.message).toMatch(/Inner3 \(layer 17\) is a signal or plane layer/);
      expect(err.details.canvasMessageHidden).toBe(true);
    });

    it("passes a real EasyEDA message through", () => {
      const err = canvasRefusal("pcb_PrimitiveFill.modify", { kind: "fill" }, new Error("INVALID_LAYER")) as Error & {
        code: string;
      };
      expect(err.code).toBe("modify_failed");
      expect(err.message).toBe("pcb_PrimitiveFill.modify failed: INVALID_LAYER");
    });
  });

  describe("polygon conversion", () => {
    const rect = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 50 },
      { x: 0, y: 50 }
    ];

    it("builds a closed L-mode source in the track frame (no Y flip)", () => {
      // EasyEDA Pro 4.1.101 canvas: an open "Copper Region" path makes the create return nothing.
      expect(pointsToPolygonSource(rect)).toEqual([0, 0, "L", 100, 0, 100, 50, 0, 50, 0, 0]);
    });

    it("does not repeat a closing vertex that is already there", () => {
      expect(pointsToPolygonSource([...rect, { x: 0, y: 0 }])).toEqual([0, 0, "L", 100, 0, 100, 50, 0, 50, 0, 0]);
    });

    it("keeps negative board coordinates as they are", () => {
      const pts = [
        { x: 17870, y: -2975 },
        { x: 19449.6, y: -2975 },
        { x: 19449.6, y: -2365.3 }
      ];
      expect(pointsToPolygonSource(pts)).toEqual([17870, -2975, "L", 19449.6, -2975, 19449.6, -2365.3, 17870, -2975]);
    });

    it("round-trips points through a polygon source", () => {
      expect(polygonSourceToPoints(pointsToPolygonSource(rect))).toEqual(rect);
    });

    it("reads R, CIRCLE, ARC and C sources back in the same frame", () => {
      expect(polygonSourceToPoints(["R", 10, 40, 40, 20, 0, 0])).toEqual([
        { x: 10, y: 40 },
        { x: 50, y: 40 },
        { x: 50, y: 60 },
        { x: 10, y: 60 }
      ]);
      expect(polygonSourceToPoints(["CIRCLE", 0, 0, 10])).toHaveLength(16);
      expect(polygonSourceToPoints([0, 0, "L", 10, 0, "ARC", 90, 10, 10, "C", 8, 12, 2, 12, 0, 10])).toEqual([
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 10, y: 10 },
        { x: 0, y: 10 }
      ]);
    });

    it("rejects outlines without area", () => {
      expect(() =>
        assertZoneOutline([
          { x: 0, y: 0 },
          { x: 10, y: 0 },
          { x: 20, y: 0 }
        ])
      ).toThrow(/zero area/);
      expect(() =>
        assertZoneOutline([
          { x: 0, y: 0 },
          { x: 10, y: 0 },
          { x: 0, y: 0 }
        ])
      ).toThrow(/3 distinct vertices/);
      expect(() => assertZoneOutline(rect)).not.toThrow();
    });

    it("takes the outer ring of a complex polygon and reads IPCB_Polygon objects", () => {
      const complex = [
        [0, 0, "L", 10, 0, 10, -10],
        [2, -2, "L", 4, -2, 4, -4]
      ];
      expect(polygonSourceToPoints(complex)).toHaveLength(3);
      expect(polygonObjectSource({ getSource: () => [1, 2, "L", 3, 4, 5, 6] })).toEqual([1, 2, "L", 3, 4, 5, 6]);
      expect(polygonObjectSource({ polygon: [1, 2] })).toEqual([1, 2]);
    });
  });

  describe("create options", () => {
    it("parses pour options from properties and refills by default", () => {
      expect(parseCreateOptions(undefined, "pour")).toEqual({ rebuild: true });
      expect(
        parseCreateOptions(
          { pourName: "SW_node", pourPriority: 2, preserveSilos: false, lineWidth: 10, locked: true },
          "pour"
        )
      ).toEqual({
        pourName: "SW_node",
        pourPriority: 2,
        preserveSilos: false,
        lineWidth: 10,
        primitiveLock: true,
        rebuild: true
      });
      expect(parseCreateOptions({ rebuild: false }, "pour")).toEqual({ rebuild: false });
    });

    it("rejects unknown and pour-only options", () => {
      expect(() => parseCreateOptions({ thermalRelief: true }, "pour")).toThrow(
        /Unsupported copper zone create option/
      );
      expect(() => parseCreateOptions({ pourPriority: -1 }, "pour")).toThrow(/pourPriority/);
      expect(() => parseCreateOptions({ pourName: "x" }, "fill")).toThrow(/pours only/);
      expect(parseCreateOptions({}, "fill")).toEqual({ rebuild: false });
    });
  });

  describe("modify plans", () => {
    it("maps properties onto IPCB_PrimitivePourModifyOptions and refills on geometry changes", () => {
      const { plan, warnings } = buildModifyPlan(
        "pour",
        {
          fillType: "hatched",
          layer: "Inner1",
          points: [
            { x: 0, y: 0 },
            { x: 5, y: 0 },
            { x: 5, y: 5 }
          ]
        },
        parsePointList
      );
      expect(plan).toEqual({
        pourFillMethod: "90grid",
        layer: 15,
        points: [
          { x: 0, y: 0 },
          { x: 5, y: 0 },
          { x: 5, y: 5 }
        ],
        rebuild: true
      });
      expect(warnings).toEqual([]);
    });

    it("does not refill for a rename only", () => {
      expect(buildModifyPlan("pour", { pourName: "PGND" }, parsePointList).plan).toEqual({
        pourName: "PGND",
        rebuild: false
      });
    });

    it("warns about clearance and refuses a clearance-only change", () => {
      expect(buildModifyPlan("pour", { net: "GND", clearance: 0.3 }, parsePointList).warnings).toEqual([
        CLEARANCE_NOT_APPLIED
      ]);
      expect(() => buildModifyPlan("pour", { clearance: 0.3 }, parsePointList)).toThrow(/Nothing to change/);
    });

    it("refuses kind changes, unknown keys and pour-only keys on fills", () => {
      expect(() => buildModifyPlan("pour", { fillType: "fill" }, parsePointList)).toThrow(/Cannot turn a pour/);
      expect(() => buildModifyPlan("pour", { hatchWidth: 3 }, parsePointList)).toThrow(/Unsupported copper zone/);
      expect(() => buildModifyPlan("fill", { pourPriority: 1 }, parsePointList)).toThrow(/pours only/);
      expect(() => buildModifyPlan("pour", { net: "" }, parsePointList)).toThrow(/non-empty 'net'/);
    });
  });
});
