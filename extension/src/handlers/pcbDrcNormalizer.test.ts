import { describe, expect, it } from "vitest";
import {
  classifyDrcRule,
  extractViolationCoordinates,
  extractViolationEvidence,
  extractViolationNets,
  extractViolationPrimitiveIds,
  filterAndLimitViolations,
  flattenDrcTree,
  normalizeDrcViolation,
  parseDrcObjects,
  parseDrcPanelText,
  summarizeDrcViolations
} from "./pcbDrcNormalizer.js";

describe("pcbDrcNormalizer", () => {
  describe("classifyDrcRule", () => {
    it("classifies clearance violations", () => {
      expect(classifyDrcRule("TrackClearance", "Track to pad clearance")).toEqual({
        rule: "TrackClearance",
        category: "Clearance"
      });
      expect(classifyDrcRule(undefined, "Clearance violation between nets GND and VCC")).toEqual({
        rule: "Clearance",
        category: "Clearance"
      });
      expect(classifyDrcRule(undefined, "Hole to track clearance distance error")).toEqual({
        rule: "HoleClearance",
        category: "Hole"
      });
      expect(classifyDrcRule(undefined, "Silk to copper clearance violation")).toEqual({
        rule: "SilkClearance",
        category: "Silkscreen"
      });
    });

    it("classifies short circuit violations", () => {
      expect(classifyDrcRule("ShortCircuit", "Short between Track and Pad")).toEqual({
        rule: "ShortCircuit",
        category: "ShortCircuit"
      });
      expect(classifyDrcRule(undefined, "Curto-circuito entre trilha e plano")).toEqual({
        rule: "ShortCircuit",
        category: "ShortCircuit"
      });
    });

    it("classifies unrouted nets", () => {
      expect(classifyDrcRule(undefined, "Unrouted net connection on Net CLK")).toEqual({
        rule: "UnroutedNet",
        category: "Unrouted"
      });
      expect(classifyDrcRule(undefined, "Ratsnest airwire incomplete for Net RESET")).toEqual({
        rule: "UnroutedNet",
        category: "Unrouted"
      });
    });

    it("classifies track width and hole size violations", () => {
      expect(classifyDrcRule(undefined, "Track width is 0.15mm, required minimum is 0.25mm")).toEqual({
        rule: "TrackWidth",
        category: "Geometry"
      });
      expect(classifyDrcRule(undefined, "Via hole diameter 0.2mm is too small")).toEqual({
        rule: "HoleSize",
        category: "Hole"
      });
      expect(classifyDrcRule("ViaDimension", "Via outer diameter violation")).toEqual({
        rule: "ViaDimension",
        category: "Hole"
      });
    });

    it("classifies keepout and component violations", () => {
      expect(classifyDrcRule(undefined, "Keepout violation on top copper")).toEqual({
        rule: "KeepoutViolation",
        category: "Keepout"
      });
      expect(classifyDrcRule(undefined, "Component courtyard overlap between U1 and U2")).toEqual({
        rule: "ComponentClearance",
        category: "Component"
      });
    });

    it("falls back to General for unspecified messages", () => {
      expect(classifyDrcRule(undefined, "Unspecified PCB anomaly")).toEqual({
        rule: "General",
        category: "General"
      });
    });
  });

  describe("extractViolationCoordinates", () => {
    it("extracts from direct record fields", () => {
      expect(extractViolationCoordinates({ x: 100, y: 200, x2: 150, y2: 250 }, "")).toEqual({
        x: 100,
        y: 200,
        x2: 150,
        y2: 250
      });
      expect(extractViolationCoordinates({ coordX: 50, coordY: 75 }, "")).toEqual({
        x: 50,
        y: 75
      });
    });

    it("extracts from message pattern (x, y)", () => {
      expect(extractViolationCoordinates({}, "Violation at (12.34, 56.78) on TopLayer")).toEqual({
        x: 12.34,
        y: 56.78
      });
    });

    it("returns undefined when no coordinates present", () => {
      expect(extractViolationCoordinates({}, "General error without coords")).toBeUndefined();
    });
  });

  describe("extractViolationNets", () => {
    it("extracts nets from arrays and single properties", () => {
      expect(extractViolationNets({ nets: ["GND", "VCC"] }, "")).toEqual(["GND", "VCC"]);
      expect(extractViolationNets({ net: "RESET" }, "")).toEqual(["RESET"]);
    });

    it("extracts nets mentioned in message string", () => {
      expect(extractViolationNets({}, "Clearance between Net GND and Net +3V3 at (10, 20)")).toEqual(["GND", "+3V3"]);
    });
  });

  describe("extractViolationPrimitiveIds", () => {
    it("extracts primitive IDs from record arrays and single properties", () => {
      expect(extractViolationPrimitiveIds({ primitiveIds: ["trk-1", "pad-2"] }, "")).toEqual(["trk-1", "pad-2"]);
      expect(extractViolationPrimitiveIds({ primitiveId: "via-99" }, "")).toEqual(["via-99"]);
    });

    it("extracts bracketed IDs from message", () => {
      expect(extractViolationPrimitiveIds({}, "Collision between [track-101] and [pad-202]")).toEqual([
        "track-101",
        "pad-202"
      ]);
    });
  });

  describe("extractViolationEvidence", () => {
    it("extracts numeric evidence with difference calculation", () => {
      const evidence = extractViolationEvidence({ actual: 0.12, expected: 0.2 }, "");
      expect(evidence).toBeDefined();
      expect(evidence?.actual).toBe(0.12);
      expect(evidence?.expected).toBe(0.2);
      expect(evidence?.difference).toBe(-0.08);
      expect(evidence?.description).toContain("deviates from expected rule");
    });

    it("parses actual and required from message string", () => {
      const evidence = extractViolationEvidence({}, "Clearance error: actual 0.15mm, required 0.25mm");
      expect(evidence).toBeDefined();
      expect(evidence?.actual).toBe(0.15);
      expect(evidence?.expected).toBe(0.25);
      expect(evidence?.difference).toBe(-0.1);
    });

    it("returns undefined when no evidence fields present", () => {
      expect(extractViolationEvidence({}, "Plain error message")).toBeUndefined();
    });
  });

  describe("normalizeDrcViolation", () => {
    it("normalizes string violation", () => {
      const violation = normalizeDrcViolation(
        "Clearance violation between Net GND and Net VCC: actual 0.12mm, required 0.20mm at (15.5, 20.0)",
        0
      );
      expect(violation.id).toBe("violation-1");
      expect(violation.rule).toBe("Clearance");
      expect(violation.category).toBe("Clearance");
      expect(violation.severity).toBe("error");
      expect(violation.nets).toContain("GND");
      expect(violation.nets).toContain("VCC");
      expect(violation.coordinates).toEqual({ x: 15.5, y: 20 });
      expect(violation.evidence?.difference).toBe(-0.08);
      expect(violation.raw).toBe(
        "Clearance violation between Net GND and Net VCC: actual 0.12mm, required 0.20mm at (15.5, 20.0)"
      );
    });

    it("normalizes rich record violation", () => {
      const raw = {
        id: "drc-err-42",
        rule: "TrackWidth",
        desc: "Track [trk-5] width 0.15mm is less than min 0.25mm on TopLayer",
        level: "warning",
        primitiveIds: ["trk-5"],
        layer: "TopLayer",
        net: "SIG_A",
        x: 100,
        y: 200,
        actual: 0.15,
        required: 0.25
      };
      const violation = normalizeDrcViolation(raw, 5);

      expect(violation.id).toBe("drc-err-42");
      expect(violation.rule).toBe("TrackWidth");
      expect(violation.category).toBe("Geometry");
      expect(violation.severity).toBe("warning");
      expect(violation.primitiveIds).toEqual(["trk-5"]);
      expect(violation.layer).toBe("TopLayer");
      expect(violation.nets).toEqual(["SIG_A"]);
      expect(violation.coordinates).toEqual({ x: 100, y: 200 });
      expect(violation.evidence?.difference).toBe(-0.1);
    });
  });

  describe("EasyEDA verbose DRC records", () => {
    const CLEARANCE =
      "Clearance Error, Hole to Track, copperThickness1oz, Track (3V3): e6981, Hole (CGND): e1906, PWR, distance 0mm, should be >= 0.176mm";
    const CONNECTION = "Connection Error, SMD Pad (CGND): TP2_1 is disconnected";

    it("parses objects as kind, net and id", () => {
      expect(parseDrcObjects(CLEARANCE)).toEqual([
        { kind: "Track", net: "3V3", id: "e6981" },
        { kind: "Hole", net: "CGND", id: "e1906" }
      ]);
      expect(parseDrcObjects(CONNECTION)).toEqual([{ kind: "SMD Pad", net: "CGND", id: "TP2_1" }]);
      expect(parseDrcObjects("Via (): e12")).toEqual([{ kind: "Via", id: "e12" }]);
    });

    it("splits DRC panel text into header levels, objects and layer", () => {
      const parsed = parseDrcPanelText(CLEARANCE);
      expect(parsed.header).toEqual(["Clearance Error", "Hole to Track", "copperThickness1oz"]);
      expect(parsed.objects).toHaveLength(2);
      expect(parsed.layer).toBe("PWR");
      expect(parseDrcPanelText(CONNECTION).layer).toBeUndefined();
    });

    it("normalizes a clearance panel string into rule, category, objects, layer and evidence", () => {
      const v = normalizeDrcViolation(CLEARANCE, 0);
      expect(v.rule).toBe("Hole to Track");
      expect(v.category).toBe("Clearance");
      expect(v.errorType).toBe("Clearance Error");
      expect(v.ruleName).toBe("copperThickness1oz");
      expect(v.layer).toBe("PWR");
      expect(v.message).toBe(CLEARANCE);
      expect(v.severity).toBe("error");
      expect(v.objects).toEqual([
        { kind: "Track", net: "3V3", id: "e6981" },
        { kind: "Hole", net: "CGND", id: "e1906" }
      ]);
      expect(v.nets).toEqual(["3V3", "CGND"]);
      expect(v.primitiveIds).toEqual(["e6981", "e1906"]);
      expect(v.evidence).toMatchObject({ actual: 0, expected: 0.176, unit: "mm", difference: -0.176 });
    });

    it("normalizes a connection error and keeps pad references out of primitiveIds", () => {
      const v = normalizeDrcViolation(CONNECTION, 3);
      expect(v.id).toBe("violation-4");
      expect(v.rule).toBe("Connection");
      expect(v.category).toBe("Connection");
      expect(v.objects).toEqual([{ kind: "SMD Pad", net: "CGND", id: "TP2_1" }]);
      expect(v.nets).toEqual(["CGND"]);
      expect(v.primitiveIds).toEqual([]);
    });

    it("prefixes the tree group path to a leaf string", () => {
      const v = normalizeDrcViolation(
        "Track (3V3): e6981, Hole (CGND): e1906, PWR, distance 0mm, should be >= 0.176mm",
        0,
        {
          group: ["Clearance Error (1)", "Hole to Track", "copperThickness1oz"]
        }
      );
      expect(v.message).toBe(CLEARANCE);
      expect(v.group).toEqual(["Clearance Error", "Hole to Track", "copperThickness1oz"]);
      expect(v.rule).toBe("Hole to Track");
      expect(v.category).toBe("Clearance");
      expect(v.layer).toBe("PWR");
    });

    it("normalizes an IPCB_DrcViolation record", () => {
      const v = normalizeDrcViolation(
        {
          ruleName: "copperThickness1oz",
          errorType: "Clearance Error",
          layerIds: [15],
          position: { x: 1200, y: -340 },
          obj1: "e6981",
          obj1Type: "Track",
          obj2: "e1906",
          obj2Type: "Hole",
          explanation: "Track (3V3): e6981, Hole (CGND): e1906, distance 0mm, should be >= 0.176mm",
          minDistance: 6.93,
          clearance: 0,
          globalIndex: "drc-17"
        },
        0,
        { layerNames: new Map([[15, "PWR"]]) }
      );
      expect(v.id).toBe("drc-17");
      expect(v.rule).toBe("copperThickness1oz");
      expect(v.category).toBe("Clearance");
      expect(v.layer).toBe("PWR");
      expect(v.layerIds).toEqual([15]);
      expect(v.coordinates).toEqual({ x: 1200, y: -340 });
      expect(v.objects).toEqual([
        { kind: "Track", id: "e6981", net: "3V3" },
        { kind: "Hole", id: "e1906", net: "CGND" }
      ]);
      expect(v.evidence).toMatchObject({ actual: 0, expected: 6.93 });
    });

    it("reads verbose check() records: obj1 {typeName, suffix}, objs and 10-mil positions", () => {
      // Shape seen on the live board (15 Dec): a Connection Error leaf from check(true, false, true).
      const v = normalizeDrcViolation(
        {
          obj1: { typeName: "SMD Pad", suffix: "(CGND): TP2_1" },
          objs: ["0329b09b31cc51d0e6"],
          pos: { x: 2075.0845, y: -372.51 },
          errData: { position: { x: 2075.0845, y: -372.51 } }
        },
        0,
        { group: ["Connection Error", "CGND", "Common"] }
      );
      expect(v.objects).toEqual([{ kind: "SMD Pad", net: "CGND", id: "TP2_1", primitiveId: "0329b09b31cc51d0e6" }]);
      expect(v.primitiveIds).toEqual(["0329b09b31cc51d0e6"]);
      expect(v.nets).toContain("CGND");
      expect(v.coordinates).toEqual({ x: 20750.845, y: -3725.1 });
      expect(v.category).toBe("Connection");
      expect(v.message).toContain("SMD Pad (CGND): TP2_1");

      const fromErrData = normalizeDrcViolation({ errData: { position: { x: 10, y: -2.5 } } }, 1);
      expect(fromErrData.coordinates).toEqual({ x: 100, y: -25 });
    });

    it("renders the explanation of a live verbose record into message, with rule, layer and position", () => {
      // violations[0].raw from easyeda_run_drc on the live board, 15 Dec 15:22 (group ["Connection Error", "CGND"]).
      const raw = {
        visible: true,
        errorType: "Connection Error",
        errorObjType: "SMD Pad",
        ruleName: "Common",
        obj1: { typeName: "SMD Pad", suffix: "(CGND): TP2_1" },
        isFree: false,
        net: "CGND",
        explanation: {
          str: "{obj1} is disconnected from other objects of the same network",
          param: { obj1: "Object 1", type: "ConnectError" },
          errData: {
            globalIndex: "err4",
            position: { x: 2075.0845, y: -372.51165 },
            name: "Common",
            obj1: "0329b09b31cc51d0e6",
            obj1Type: "SMD Pad",
            net: "CGND",
            isFree: false,
            layerIds: [2],
            errorType: "No Connection",
            obj1Suffix: "(CGND): TP2_1"
          }
        },
        objs: ["0329b09b31cc51d0e6"],
        globalIndex: "err4",
        pos: { x: 2075.0845, y: -372.51165 },
        parentId: "DRCTab|_|Errors|_|Connection Error|_|CGND"
      };
      const v = normalizeDrcViolation(raw, 0, { group: ["Connection Error", "CGND (4)"] });

      expect(v.message).toBe(
        "Connection Error, CGND, Common, SMD Pad (CGND): TP2_1 is disconnected from other objects of the same network"
      );
      expect(v.id).toBe("err4");
      expect(v.rule).toBe("No Connection");
      expect(v.category).toBe("Connection");
      expect(v.errorType).toBe("Connection Error");
      expect(v.ruleName).toBe("Common");
      expect(v.group).toEqual(["Connection Error", "CGND"]);
      expect(v.layer).toBe("BottomLayer");
      expect(v.layerIds).toEqual([2]);
      expect(v.nets).toEqual(["CGND"]);
      expect(v.objects).toEqual([{ kind: "SMD Pad", net: "CGND", id: "TP2_1", primitiveId: "0329b09b31cc51d0e6" }]);
      expect(v.primitiveIds).toEqual(["0329b09b31cc51d0e6"]);
      expect(v.coordinates?.x).toBeCloseTo(20750.845, 2);
      expect(v.coordinates?.y).toBeCloseTo(-3725.1165, 2);
    });

    it("fills {obj2} and other placeholders, and reads a via on the multi layer", () => {
      const v = normalizeDrcViolation(
        {
          errorType: "Clearance Error",
          ruleName: "copperThickness1oz",
          obj1: { typeName: "Track", suffix: "(3V3): e6981" },
          obj2: { typeName: "Via", suffix: "(CGND): e1558" },
          explanation: {
            str: "{obj1} to {obj2}: distance {clearance}mil, should be >= {minDistance}mil {unknown}",
            errData: { errorType: "Via to Track", layerIds: [12], clearance: 2, minDistance: 6.93 }
          },
          objs: ["p1", "p2"]
        },
        0,
        { group: ["Clearance Error"] }
      );
      expect(v.message).toBe(
        "Clearance Error, copperThickness1oz, Track (3V3): e6981 to Via (CGND): e1558: distance 2mil, should be >= 6.93mil {unknown}"
      );
      expect(v.rule).toBe("Via to Track");
      expect(v.category).toBe("Clearance");
      expect(v.layer).toBe("Multi");
      expect(v.objects?.map((o) => o.primitiveId)).toEqual(["p1", "p2"]);
      expect(v.evidence).toMatchObject({ actual: 2, expected: 6.93 });
    });

    // Live "Plane Zone to Via" leaf (bridge 0.5.3, U25 layout session); fields as reported by the peer session.
    const planeZoneToVia = {
      visible: true,
      errorType: "Clearance Error",
      errorObjType: "Plane Zone to Via",
      ruleName: "copperThickness1oz",
      obj1: { typeName: "Plane Zone", suffix: "(CGND): e-1" },
      obj2: { typeName: "Via", suffix: "(OUT_BB): e1907" },
      layer: "GND",
      explanation: {
        str: "{obj1} to {obj2} distance is {minDistance}, should be {shouldBe}",
        param: { obj1: "Object 1", obj2: "Object 2", minDistance: "0mm", shouldBe: ">= 0.254mm" },
        errData: {
          globalIndex: "err9",
          position: { x: 2010.5, y: -390.25 },
          name: "copperThickness1oz",
          obj1: "4b1039a0dc43d633",
          obj1Type: "Plane Zone",
          obj2: "e1907",
          obj2Type: "Via",
          layerIds: [15],
          minDistance: 0
        }
      },
      globalIndex: "err9",
      pos: { x: 2010.5, y: -390.25 }
    };

    it("reads a live clearance leaf: placeholders from param, measured minDistance vs shouldBe", () => {
      const v = normalizeDrcViolation(planeZoneToVia, 0, { group: ["Clearance Error (2)"] });
      expect(v.message).toBe(
        "Clearance Error, copperThickness1oz, Plane Zone (CGND): e-1 to Via (OUT_BB): e1907 distance is 0mm, should be >= 0.254mm"
      );
      expect(v.rule).toBe("Plane Zone to Via");
      expect(v.category).toBe("Clearance");
      expect(v.ruleName).toBe("copperThickness1oz");
      expect(v.layer).toBe("GND");
      expect(v.layerIds).toEqual([15]);
      expect(v.objects).toEqual([
        { kind: "Plane Zone", net: "CGND", id: "e-1", primitiveId: "4b1039a0dc43d633" },
        { kind: "Via", net: "OUT_BB", id: "e1907", primitiveId: "e1907" }
      ]);
      expect(v.primitiveIds).toEqual(["4b1039a0dc43d633", "e1907"]);
      expect(v.nets).toEqual(["CGND", "OUT_BB"]);
      expect(v.evidence).toMatchObject({ actual: 0, expected: 0.254, unit: "mm", difference: -0.254 });
      expect(v.coordinates).toEqual({ x: 20105, y: -3902.5 });
    });

    it("names multi-layer clearance leaves from board layer names, and kinds with parentheses", () => {
      const holeToPlane = {
        ...planeZoneToVia,
        errorObjType: "Hole to Plane Zone",
        layer: undefined,
        obj1: { typeName: "Hole", suffix: "(OUT_BB): e1907" },
        obj2: { typeName: "Plane Zone", suffix: "(CGND): e-1" },
        explanation: {
          ...planeZoneToVia.explanation,
          errData: {
            ...planeZoneToVia.explanation.errData,
            obj1: "e1907",
            obj2: "4b1039a0dc43d633",
            layerIds: [15, 12]
          }
        }
      };
      const hole = normalizeDrcViolation(holeToPlane, 0, { layerNames: new Map([[15, "GND"]]) });
      expect(hole.rule).toBe("Hole to Plane Zone");
      expect(hole.layer).toBe("GND, Multi");

      const region = normalizeDrcViolation(
        {
          ...planeZoneToVia,
          errorObjType: "Copper Region(Filled) to SMD Pad",
          obj1: { typeName: "Copper Region(Filled)", suffix: "(GND): e5" },
          obj2: { typeName: "SMD Pad", suffix: "(SW): U25_3" }
        },
        0
      );
      expect(region.rule).toBe("Copper Region(Filled) to SMD Pad");
      expect(region.objects?.slice(0, 2)).toEqual([
        { kind: "Copper Region(Filled)", net: "GND", id: "e5", primitiveId: "4b1039a0dc43d633" },
        { kind: "SMD Pad", net: "SW", id: "U25_3", primitiveId: "e1907" }
      ]);
      expect(region.message).toContain("Copper Region(Filled) (GND): e5 to SMD Pad (SW): U25_3 distance is 0mm");
    });

    it("names layers from EPCB_LayerId when board names are unknown", () => {
      const v = normalizeDrcViolation(
        { errorType: "Hole to Track", layerIds: [1, 16], obj1: "e1", obj1Type: "Track", explanation: "" },
        0
      );
      expect(v.layer).toBe("TopLayer, Inner2");
      expect(v.rule).toBe("Hole to Track");
      expect(v.message).toContain("Track (): e1");
    });

    it("flattens a grouped verbose tree into leaves with their group path", () => {
      const leaves = flattenDrcTree([
        {
          name: "Connection Error (2)",
          children: ["SMD Pad (CGND): TP2_1 is disconnected", "SMD Pad (CGND): TP2_2 is disconnected"]
        },
        {
          title: "Clearance Error",
          list: [{ name: "Hole to Track", children: [{ name: "copperThickness1oz", children: [{ text: "x" }] }] }]
        },
        { ruleName: "r", errorType: "e", obj1: "e5", children: [] }
      ]);
      expect(leaves).toHaveLength(4);
      expect(leaves[0]).toEqual({ path: ["Connection Error"], value: "SMD Pad (CGND): TP2_1 is disconnected" });
      expect(leaves[2].path).toEqual(["Clearance Error", "Hole to Track", "copperThickness1oz"]);
      expect(leaves[3].path).toEqual([]);
      expect(flattenDrcTree([{ rule: "Clearance", primitiveIds: ["a"], items: ["trk-1"] }])).toHaveLength(1);
    });
  });

  describe("summarizeDrcViolations", () => {
    it("summarizes by rule, category, severity, and layer", () => {
      const violations = [
        normalizeDrcViolation({ rule: "Clearance", severity: "error", layer: "Top" }, 0),
        normalizeDrcViolation({ rule: "Clearance", severity: "error", layer: "Top" }, 1),
        normalizeDrcViolation({ rule: "TrackWidth", severity: "warning", layer: "Bottom" }, 2),
        normalizeDrcViolation({ rule: "ShortCircuit", severity: "error", layer: "Top" }, 3)
      ];

      const summary = summarizeDrcViolations(violations);
      expect(summary.totalViolations).toBe(4);
      expect(summary.errors).toBe(3);
      expect(summary.warnings).toBe(1);
      expect(summary.bySeverity).toEqual({ error: 3, warning: 1 });
      expect(summary.byRule).toEqual({
        Clearance: 2,
        TrackWidth: 1,
        ShortCircuit: 1
      });
      expect(summary.byLayer).toEqual({
        Top: 3,
        Bottom: 1
      });
      expect(summary.topViolatedRules[0]).toEqual({ rule: "Clearance", count: 2 });
    });
  });

  describe("filterAndLimitViolations", () => {
    const violations = [
      normalizeDrcViolation({ rule: "Clearance", severity: "error" }, 0),
      normalizeDrcViolation({ rule: "Clearance", severity: "warning" }, 1),
      normalizeDrcViolation({ rule: "TrackWidth", severity: "error" }, 2),
      normalizeDrcViolation({ rule: "ShortCircuit", severity: "error" }, 3)
    ];

    it("filters by severity", () => {
      const { filtered, totalMatches } = filterAndLimitViolations(violations, { severity: "warning" });
      expect(totalMatches).toBe(1);
      expect(filtered).toHaveLength(1);
      expect(filtered[0].rule).toBe("Clearance");
      expect(filtered[0].severity).toBe("warning");
    });

    it("filters by rule", () => {
      const { filtered, totalMatches } = filterAndLimitViolations(violations, { rule: "Clearance" });
      expect(totalMatches).toBe(2);
      expect(filtered).toHaveLength(2);
    });

    it("truncates with limit and reports warning", () => {
      const { filtered, totalMatches, warnings } = filterAndLimitViolations(violations, { limit: 2 });
      expect(totalMatches).toBe(4);
      expect(filtered).toHaveLength(2);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("truncated to 2 items");
    });
  });
});
