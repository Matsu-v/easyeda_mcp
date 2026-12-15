import { isRecord, numeric, pickString, sanitize, stringOrUndefined } from "../helpers.js";
import { copperLayerName } from "../mutation/pcbCopperPour.js";

export interface DrcEvidence {
  actual?: string | number;
  expected?: string | number;
  difference?: number;
  description?: string;
  unit?: string;
  [key: string]: unknown;
}

/** One board object involved in a violation, e.g. `Track (3V3): e6981` → `{ kind: "Track", net: "3V3", id: "e6981" }`. */
export interface DrcObjectRef {
  kind: string;
  net?: string;
  id?: string;
  /** EasyEDA primitive id, when the record lists one per object (`objs`). */
  primitiveId?: string;
}

export interface NormalizedDrcViolation {
  id: string;
  rule: string;
  category: string;
  message: string;
  severity: "error" | "warning";
  primitiveIds: string[];
  /** Objects involved in the violation (kind, net and id), parsed from the EasyEDA record or its text. */
  objects?: DrcObjectRef[];
  layer?: string;
  layerIds?: number[];
  /** EasyEDA's own error type (DRC panel level 1, e.g. "Clearance Error"), when known. */
  errorType?: string;
  /** EasyEDA rule name from the rule configuration (e.g. "copperThickness1oz"), when known. */
  ruleName?: string;
  /** Group path in the verbose DRC tree (DRC panel levels above the record). */
  group?: string[];
  nets: string[];
  coordinates?: {
    x?: number;
    y?: number;
    x2?: number;
    y2?: number;
  };
  evidence?: DrcEvidence;
  raw: Record<string, unknown> | string;
}

/** Extra context for {@link normalizeDrcViolation}. */
export interface DrcNormalizeContext {
  /** Group labels above the record in the verbose DRC tree. */
  group?: string[];
  /** Board layer names by `EPCB_LayerId`, from `pcb_Layer.getAllLayers()`. */
  layerNames?: ReadonlyMap<number, string>;
}

/** A leaf of the verbose DRC tree with the group labels above it. */
export interface DrcTreeLeaf {
  path: string[];
  value: unknown;
}

export interface DrcSummary {
  totalViolations: number;
  errors: number;
  warnings: number;
  byRule: Record<string, number>;
  byCategory: Record<string, number>;
  bySeverity: {
    error: number;
    warning: number;
  };
  byLayer: Record<string, number>;
  topViolatedRules: Array<{ rule: string; count: number }>;
}

export interface EditorDrcComparison {
  editorApiQueried: boolean;
  editorErrorCount?: number;
  checkErrorCount: number;
  matched: boolean | null;
  ruleConfigName?: string;
  note: string;
}

/**
 * Classifies rule name and category from rule code, type, or human-readable message.
 */
export function classifyDrcRule(rawRule: string | undefined, message: string): { rule: string; category: string } {
  const combined = `${rawRule ?? ""} ${message}`.toLowerCase();

  if (/clearance|distancia|clear|\bdistance\b/i.test(combined)) {
    if (/hole|drill|pad/i.test(combined) && /hole/i.test(combined)) {
      return { rule: "HoleClearance", category: "Hole" };
    }
    if (/silk/i.test(combined)) {
      return { rule: "SilkClearance", category: "Silkscreen" };
    }
    return { rule: rawRule && !/general|error/i.test(rawRule) ? rawRule : "Clearance", category: "Clearance" };
  }

  if (/short|curto/i.test(combined)) {
    return { rule: rawRule && !/general|error/i.test(rawRule) ? rawRule : "ShortCircuit", category: "ShortCircuit" };
  }

  if (/unroute|ratsnest|incomplete|open net|desconectad/i.test(combined)) {
    return { rule: rawRule && !/general|error/i.test(rawRule) ? rawRule : "UnroutedNet", category: "Unrouted" };
  }

  if (/connection error|no connection|disconnect|not connected|unconnected/i.test(combined)) {
    return { rule: rawRule && !/general|error/i.test(rawRule) ? rawRule : "Connection", category: "Connection" };
  }

  if (/width|largura/i.test(combined)) {
    return { rule: rawRule && !/general|error/i.test(rawRule) ? rawRule : "TrackWidth", category: "Geometry" };
  }

  if (/hole|drill|furacao|furo/i.test(combined)) {
    return { rule: rawRule && !/general|error/i.test(rawRule) ? rawRule : "HoleSize", category: "Hole" };
  }

  if (/via/i.test(combined)) {
    return { rule: rawRule && !/general|error/i.test(rawRule) ? rawRule : "ViaDimension", category: "Hole" };
  }

  if (/keepout|restricao/i.test(combined)) {
    return { rule: rawRule && !/general|error/i.test(rawRule) ? rawRule : "KeepoutViolation", category: "Keepout" };
  }

  if (/silk|silkscreen|legenda/i.test(combined)) {
    return { rule: rawRule && !/general|error/i.test(rawRule) ? rawRule : "SilkClearance", category: "Silkscreen" };
  }

  if (/component|courtyard|overlap|colis/i.test(combined)) {
    return { rule: rawRule && !/general|error/i.test(rawRule) ? rawRule : "ComponentClearance", category: "Component" };
  }

  if (/diff|differential/i.test(combined)) {
    return { rule: rawRule && !/general|error/i.test(rawRule) ? rawRule : "DifferentialPair", category: "Geometry" };
  }

  return {
    rule: rawRule && !/general|error/i.test(rawRule) ? rawRule : "General",
    category: "General"
  };
}

/**
 * Extracts coordinates from record fields or embeds inside the message string.
 */
export function extractViolationCoordinates(
  rec: Record<string, unknown>,
  message: string
): { x?: number; y?: number; x2?: number; y2?: number } | undefined {
  // IPCB_DrcViolation carries `position: { x, y }` in mil. Verbose check() records carry `pos` and
  // `errData.position` in EasyEDA's internal 10-mil unit (live board: pad at 20750.8 mil reported 2075.0845).
  const position = isRecord(rec.position) ? (rec.position as Record<string, unknown>) : {};
  const errData = drcErrData(rec) ?? {};
  const internal = isRecord(rec.pos)
    ? (rec.pos as Record<string, unknown>)
    : isRecord(errData.position)
      ? (errData.position as Record<string, unknown>)
      : {};
  const fromInternal = (value: unknown): number | undefined => {
    const n = numeric(value);
    return n === undefined ? undefined : Number((n * 10).toFixed(3));
  };
  const directX = numeric(rec.x ?? rec.coordX ?? rec.x1 ?? position.x) ?? fromInternal(internal.x);
  const directY = numeric(rec.y ?? rec.coordY ?? rec.y1 ?? position.y) ?? fromInternal(internal.y);
  const directX2 = numeric(rec.x2);
  const directY2 = numeric(rec.y2);

  if (directX !== undefined || directY !== undefined) {
    const coords: { x?: number; y?: number; x2?: number; y2?: number } = {};
    if (directX !== undefined) coords.x = directX;
    if (directY !== undefined) coords.y = directY;
    if (directX2 !== undefined) coords.x2 = directX2;
    if (directY2 !== undefined) coords.y2 = directY2;
    return coords;
  }

  // Fallback: look for coordinate pair in message: "(12.34, 56.78)" or "at (12.34, 56.78)"
  const match = message.match(/\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)/);
  if (match) {
    const x = Number(match[1]);
    const y = Number(match[2]);
    if (!Number.isNaN(x) && !Number.isNaN(y)) {
      return { x, y };
    }
  }

  return undefined;
}

/**
 * Extracts affected net names from record fields or message string.
 */
export function extractViolationNets(rec: Record<string, unknown>, message: string): string[] {
  const nets = new Set<string>();

  const rawNets = rec.nets ?? rec.netNames ?? rec.net;
  if (Array.isArray(rawNets)) {
    for (const item of rawNets) {
      const s = stringOrUndefined(item);
      if (s) nets.add(s);
    }
  } else {
    const s = stringOrUndefined(rawNets);
    if (s) nets.add(s);
  }

  // Regex extract: "Net <name>" or "Net: <name>" or "(Net <name>)"
  const regex = /(?:Net|net)[:\s]+([A-Za-z0-9_+\-/$]+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(message)) !== null) {
    if (match[1] && !["error", "violation", "name"].includes(match[1].toLowerCase())) {
      nets.add(match[1]);
    }
  }

  return Array.from(nets);
}

/**
 * Extracts involved primitive IDs from record fields or message string.
 */
export function extractViolationPrimitiveIds(rec: Record<string, unknown>, message: string): string[] {
  const ids = new Set<string>();

  const rawIds = rec.primitiveIds ?? rec.primitiveId ?? rec.items ?? rec.objects ?? rec.ids ?? rec.objs;
  if (Array.isArray(rawIds)) {
    for (const item of rawIds) {
      const s = stringOrUndefined(item);
      if (s) ids.add(s);
    }
  } else {
    const s = stringOrUndefined(rawIds);
    if (s) ids.add(s);
  }

  // Regex extract bracketed primitive IDs: "[track-123]" or "[pad-456]"
  const bracketMatch = /\[([A-Za-z0-9_-]+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = bracketMatch.exec(message)) !== null) {
    if (m[1]) ids.add(m[1]);
  }

  return Array.from(ids);
}

/**
 * Extracts structured evidence (actual value vs required/expected value).
 */
export function extractViolationEvidence(rec: Record<string, unknown>, message: string): DrcEvidence | undefined {
  // IPCB_DrcViolation: `clearance` is the actual spacing, `minDistance` the rule minimum.
  let actual = rec.actual ?? rec.current ?? rec.real ?? rec.distance ?? rec.clearance ?? rec.width ?? rec.value;
  let expected = rec.expected ?? rec.required ?? rec.min ?? rec.limit ?? rec.ruleValue ?? rec.minDistance;
  let unit: string | undefined;

  if (actual === undefined || expected === undefined) {
    // Attempt regex parsing from message:
    // "actual 0.12mm, required 0.20mm" or "actual: 0.12, expected: 0.2"
    // EasyEDA DRC panel text: "distance 0mm, should be >= 0.176mm"
    const actualMatch =
      message.match(/actual[:\s=]+([0-9.]+)\s*(mm|mil)?/i) ??
      message.match(/\bdistance(?:\s+is)?[:\s=]+(-?[0-9.]+)\s*(mm|mil)?/i);
    const expectedMatch =
      message.match(/(?:required|expected|min|limit)[:\s=]+([0-9.]+)\s*(mm|mil)?/i) ??
      message.match(/should be\s*(?:>=|<=|>|<|=|≥|≤)?\s*(-?[0-9.]+)\s*(mm|mil)?/i);
    if (actualMatch) actual = Number(actualMatch[1]);
    if (expectedMatch) expected = Number(expectedMatch[1]);
    unit = actualMatch?.[2]?.toLowerCase() ?? expectedMatch?.[2]?.toLowerCase();
  }

  if (actual === undefined && expected === undefined) {
    return undefined;
  }

  const evidence: DrcEvidence = {};
  if (actual !== undefined) evidence.actual = actual as string | number;
  if (expected !== undefined) evidence.expected = expected as string | number;
  if (unit) evidence.unit = unit;

  const numActual = typeof actual === "number" ? actual : Number(actual);
  const numExpected = typeof expected === "number" ? expected : Number(expected);

  if (!Number.isNaN(numActual) && !Number.isNaN(numExpected)) {
    evidence.difference = Number((numActual - numExpected).toFixed(4));
    evidence.description = `Actual value (${numActual}) deviates from expected rule (${numExpected}) by ${evidence.difference}`;
  } else {
    evidence.description = `Actual: ${String(actual)} | Expected: ${String(expected)}`;
  }

  return evidence;
}

/**
 * Normalizes a single raw violation record into a standard NormalizedDrcViolation.
 */
export function normalizeDrcViolation(
  raw: unknown,
  index: number,
  context: DrcNormalizeContext = {}
): NormalizedDrcViolation {
  const group = (context.group ?? []).map(cleanDrcLabel).filter((label): label is string => Boolean(label));

  if (typeof raw === "string") {
    // A verbose-tree leaf string carries only the last panel level; prefix the group path so the
    // message reads like the DRC panel ("Clearance Error, Hole to Track, ..., Track (3V3): e6981, ...").
    const message = group.length ? [...group, raw].join(", ") : raw;
    return buildDrcViolation({}, message, index, group, context, raw, /warn/i.test(message));
  }

  const rec = isRecord(raw) ? (raw as Record<string, unknown>) : {};
  const text = ["message", "desc", "description", "text", "detail", "error", "msg", "content"]
    .map((key) => rec[key])
    .find((value): value is string => typeof value === "string" && value.trim() !== "");
  const explanation = renderDrcExplanation(rec, recordDrcObjects(rec));
  // IPCB_DrcViolation: a string explanation is the whole message. Verbose check() leaves: prefix the panel path.
  const message =
    text ??
    (typeof rec.explanation === "string" ? explanation : undefined) ??
    composeDrcRecordMessage(rec, group, explanation) ??
    JSON.stringify(sanitize(rec));
  const rawSeverity = String(rec.severity ?? rec.level ?? rec.type ?? "").toLowerCase();
  const warning = rawSeverity
    ? rawSeverity.includes("warn")
    : /warn/i.test(pickString(rec, ["errorType"]) ?? group[0] ?? "");
  return buildDrcViolation(rec, message, index, group, context, sanitize(rec) as Record<string, unknown>, warning);
}

function buildDrcViolation(
  rec: Record<string, unknown>,
  message: string,
  index: number,
  group: string[],
  context: DrcNormalizeContext,
  rawOut: Record<string, unknown> | string,
  warning: boolean
): NormalizedDrcViolation {
  const panel = parseDrcPanelText(message);
  // DRC panel levels: [error type, check item, rule name], e.g. ["Clearance Error", "Hole to Track", "copperThickness1oz"].
  const header = group.length ? group : panel.header;
  const errData = drcErrData(rec) ?? {};
  const errorType = pickString(rec, ["errorType"]) ?? header[0];
  const ruleName = pickString(rec, ["ruleName"]) ?? pickString(errData, ["ruleName", "name"]) ?? header[2];
  // Verbose leaves: errorType is the family ("Connection Error"), errData.errorType the check ("No Connection").
  // Clearance leaves name the object pair in errorObjType ("Plane Zone to Via"); a single type ("SMD Pad") is no check.
  const objectPair = pickString(rec, ["errorObjType"]) ?? pickString(errData, ["errorObjType"]);
  const errDataCheck = pickString(errData, ["errorType"]);
  const checkItem =
    (errDataCheck && errDataCheck !== errorType ? errDataCheck : undefined) ??
    (objectPair && /\sto\s/i.test(objectPair) ? objectPair : undefined);
  const explicitRule = pickString(rec, ["rule", "ruleCode", "code", "type", "ruleType", "name"]);

  let rule: string;
  let category: string;
  if (explicitRule || !errorType) {
    ({ rule, category } = classifyDrcRule(explicitRule, message));
  } else {
    const family = drcErrorFamily(errorType);
    category = family ?? classifyDrcRule(undefined, `${errorType} ${message}`).category;
    if (pickString(rec, ["errorType"])) {
      // IPCB_DrcViolation: errorType is either a family ("Clearance Error") or a check item ("Hole to Track").
      rule = family ? ((checkItem !== errorType ? checkItem : undefined) ?? ruleName ?? family) : errorType;
    } else {
      rule = header[1] ?? category;
    }
  }

  const layerIds = drcRecordLayerIds(rec);
  const layer =
    pickString(rec, ["layer", "layerName", "layerId"]) ??
    (typeof rec.layer === "number" ? String(rec.layer) : undefined) ??
    (layerIds.length ? layerIds.map((id) => context.layerNames?.get(id) ?? drcLayerName(id)).join(", ") : undefined) ??
    panel.layer;

  const objects = mergeDrcObjects(recordDrcObjects(rec), panel.objects);
  const nets = new Set(extractViolationNets(rec, message));
  const primitiveIds = new Set(extractViolationPrimitiveIds(rec, message));
  for (const object of objects) {
    if (object.net) nets.add(object.net);
    // `SMD Pad (CGND): TP2_1` names a pad as designator_pin and `Plane Zone (CGND): e-1` a zone without a
    // primitive; neither display id is a primitive id.
    if (object.id && !(/pad/i.test(object.kind) && object.id.includes("_")) && !/^e-\d+$/i.test(object.id)) {
      primitiveIds.add(object.id);
    }
    if (object.primitiveId) primitiveIds.add(object.primitiveId);
  }

  const id =
    pickString(rec, ["id", "violationId", "uuid", "globalIndex"]) ??
    pickString(errData, ["globalIndex"]) ??
    (typeof rec.globalIndex === "number" ? String(rec.globalIndex) : undefined) ??
    `violation-${index + 1}`;

  const violation: NormalizedDrcViolation = {
    id,
    rule,
    category,
    message,
    severity: warning ? "warning" : "error",
    primitiveIds: Array.from(primitiveIds),
    objects,
    layer,
    nets: Array.from(nets),
    coordinates: extractViolationCoordinates(rec, message),
    evidence: drcRecordEvidence(rec, errData, message),
    raw: rawOut
  };
  if (layerIds.length) violation.layerIds = layerIds;
  if (errorType) violation.errorType = errorType;
  if (ruleName) violation.ruleName = ruleName;
  if (group.length) violation.group = group;
  return violation;
}

/** Message for a record without text, e.g. an IPCB_DrcViolation with an empty `explanation`. */
function composeDrcRecordMessage(
  rec: Record<string, unknown>,
  group: string[],
  explanation: string | undefined
): string | undefined {
  const parts = [...group];
  for (const key of ["errorType", "ruleName"]) {
    const value = pickString(rec, [key]);
    if (value && !parts.includes(value)) parts.push(value);
  }
  if (explanation) {
    parts.push(explanation);
  } else {
    for (const object of recordDrcObjects(rec)) {
      parts.push(formatDrcObject(object));
    }
  }
  return parts.length ? parts.join(", ") : undefined;
}

/**
 * Verbose clearance leaves explain "{obj1} to {obj2} distance is {minDistance}, should be {shouldBe}" with
 * `explanation.param` `{ minDistance: "0mm", shouldBe: ">= 0.254mm" }`: there `minDistance` is the measured distance
 * and `shouldBe` the rule. Without `shouldBe`, IPCB_DrcViolation semantics apply (`clearance` actual, `minDistance` rule).
 */
function drcRecordEvidence(
  rec: Record<string, unknown>,
  errData: Record<string, unknown>,
  message: string
): DrcEvidence | undefined {
  const param = drcExplanationParam(rec);
  const present = (...values: unknown[]): unknown =>
    values.find((value) => typeof value === "number" || (typeof value === "string" && value.trim() !== ""));
  const shouldBe = present(param.shouldBe, errData.shouldBe, rec.shouldBe);
  if (shouldBe !== undefined) {
    const actual = parseDrcMeasure(present(param.minDistance, errData.minDistance, rec.minDistance, rec.distance));
    const expected = parseDrcMeasure(shouldBe);
    if (actual || expected) {
      const evidence: DrcEvidence = {};
      if (actual) evidence.actual = actual.value;
      if (expected) evidence.expected = expected.value;
      const unit = actual?.unit ?? expected?.unit;
      if (unit) evidence.unit = unit;
      if (actual && expected && actual.unit === expected.unit) {
        evidence.difference = Number((actual.value - expected.value).toFixed(4));
      }
      evidence.description = `Distance ${actual?.text ?? "unknown"}, should be ${expected?.text ?? "unknown"}`;
      return evidence;
    }
  }
  return extractViolationEvidence({ ...errData, ...rec }, message);
}

/** `"0mm"` → `{ value: 0, unit: "mm" }`; `">= 0.254mm"` → `{ value: 0.254, unit: "mm" }`. */
function parseDrcMeasure(value: unknown): { value: number; unit?: string; text: string } | undefined {
  if (typeof value === "number") return { value, text: String(value) };
  if (typeof value !== "string") return undefined;
  const match = value.match(/(-?\d+(?:\.\d+)?)\s*(mm|mil|inch|in)?/i);
  if (!match) return undefined;
  const measure: { value: number; unit?: string; text: string } = { value: Number(match[1]), text: value.trim() };
  if (match[2]) measure.unit = match[2].toLowerCase();
  return measure;
}

function drcExplanationParam(rec: Record<string, unknown>): Record<string, unknown> {
  const explanation = rec.explanation;
  return isRecord(explanation) && isRecord((explanation as Record<string, unknown>).param)
    ? ((explanation as Record<string, unknown>).param as Record<string, unknown>)
    : {};
}

/** `errData` of a record: top-level, or inside `explanation` (verbose check() leaves). */
function drcErrData(rec: Record<string, unknown>): Record<string, unknown> | undefined {
  if (isRecord(rec.errData)) return rec.errData as Record<string, unknown>;
  const explanation = rec.explanation;
  if (isRecord(explanation) && isRecord((explanation as Record<string, unknown>).errData)) {
    return (explanation as Record<string, unknown>).errData as Record<string, unknown>;
  }
  return undefined;
}

/** Layer ids of a DRC record (`layerIds`, or `errData.layerIds` in verbose check() leaves). */
export function drcRecordLayerIds(raw: unknown): number[] {
  if (!isRecord(raw)) return [];
  const rec = raw as Record<string, unknown>;
  const ids = Array.isArray(rec.layerIds) ? rec.layerIds : drcErrData(rec)?.layerIds;
  return Array.isArray(ids) ? (ids as unknown[]).filter((id): id is number => typeof id === "number") : [];
}

/**
 * Renders EasyEDA's explanation text: `{ str: "{obj1} is disconnected from other objects of the same network" }`
 * with `{obj1}` → `SMD Pad (CGND): TP2_1` (the record's obj1 `typeName` + `suffix`, as the DRC panel shows it).
 * Other `{key}` placeholders come from `explanation.param`, `errData`, then the record.
 */
function renderDrcExplanation(rec: Record<string, unknown>, objects: DrcObjectRef[]): string | undefined {
  const explanation = rec.explanation;
  const template =
    typeof explanation === "string"
      ? explanation
      : isRecord(explanation)
        ? pickString(explanation, ["str", "text", "message"])
        : undefined;
  if (!template?.trim()) return undefined;
  const param = drcExplanationParam(rec);
  const errData = drcErrData(rec) ?? {};
  return template
    .replace(/\{(\w+)\}/g, (whole, key: string) => {
      const objectIndex = /^obj(\d+)$/.exec(key);
      if (objectIndex) {
        const value = rec[key];
        const described = isRecord(value) ? describedDrcObjectText(value as Record<string, unknown>) : undefined;
        const object = objects[Number(objectIndex[1]) - 1];
        return described ?? (object ? formatDrcObject(object) : whole);
      }
      // `param` holds the panel's formatted values (`minDistance: "0mm"`, `shouldBe: ">= 0.254mm"`), errData raw ones.
      const value = [param[key], errData[key], rec[key]].find(
        (candidate) => (typeof candidate === "string" && candidate.trim() !== "") || typeof candidate === "number"
      );
      return value === undefined ? whole : String(value);
    })
    .trim();
}

/** `{ typeName: "SMD Pad", suffix: "(CGND): TP2_1" }` → `SMD Pad (CGND): TP2_1`. */
function describedDrcObjectText(value: Record<string, unknown>): string | undefined {
  const text = [pickString(value, ["typeName", "type", "kind", "name"]), pickString(value, ["suffix", "text", "label"])]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(" ");
  return text || undefined;
}

// `Track (3V3): e6981`, `Hole (CGND): e1906`, `SMD Pad (CGND): TP2_1`; the kind never spans a comma.
const DRC_OBJECT_PATTERN =
  /(?:^|[,;，]\s*)([\p{L}][\p{L}\p{N} _-]*?)\s*[(（]([^()（）]*)[)）]\s*[:：]\s*([^\s,;，]+)/gu;

/** Parses the objects named in DRC text, e.g. `Track (3V3): e6981` → `{ kind: "Track", net: "3V3", id: "e6981" }`. */
export function parseDrcObjects(text: string): DrcObjectRef[] {
  const objects: DrcObjectRef[] = [];
  for (const match of text.matchAll(DRC_OBJECT_PATTERN)) {
    const kind = match[1]?.trim();
    if (!kind) continue;
    const object: DrcObjectRef = { kind };
    const net = match[2]?.trim();
    if (net) object.net = net;
    const id = match[3]?.trim();
    if (id) object.id = id;
    objects.push(object);
  }
  return objects;
}

/**
 * Splits DRC panel text such as
 * `Clearance Error, Hole to Track, copperThickness1oz, Track (3V3): e6981, Hole (CGND): e1906, PWR, distance 0mm, should be >= 0.176mm`
 * into the levels before the first object (header), the objects, and the layer after them.
 */
export function parseDrcPanelText(text: string): { header: string[]; objects: DrcObjectRef[]; layer?: string } {
  const objects = parseDrcObjects(text);
  if (!objects.length) return { header: [], objects };
  const segments = text
    .split(/[,，]\s*/)
    .map((segment) => segment.trim())
    .filter(Boolean);
  const hasObject = (segment: string): boolean => parseDrcObjects(segment).length > 0;
  const first = segments.findIndex(hasObject);
  let last = first;
  segments.forEach((segment, i) => {
    if (hasObject(segment)) last = i;
  });
  const header =
    first > 0
      ? segments
          .slice(0, first)
          .map(cleanDrcLabel)
          .filter((s): s is string => Boolean(s))
      : [];
  const layer = segments
    .slice(last + 1)
    .find(
      (segment) =>
        /^[\p{L}\p{N}_.+ -]{1,32}$/u.test(segment) &&
        !/distance|should|disconnect|connect|error|clearance|\d+(?:\.\d+)?\s*(?:mm|mil)\b/i.test(segment)
    );
  return layer ? { header, objects, layer } : { header, objects };
}

/** `Clearance Error` → `Clearance`; `undefined` when the text is not an error family. */
function drcErrorFamily(errorType: string): string | undefined {
  const match = errorType.match(/^(.*?)\s*(?:errors?|错误)$/i);
  const family = match?.[1]?.trim();
  return family ? family : undefined;
}

/** Trims a DRC tree label and drops a trailing count, e.g. `Connection Error (4)` → `Connection Error`. */
function cleanDrcLabel(label: unknown): string | undefined {
  if (typeof label !== "string") return undefined;
  const cleaned = label.replace(/\s*[(（]\s*\d+\s*[)）]\s*$/, "").trim();
  return cleaned || undefined;
}

/**
 * Objects from `obj1`/`obj2`: strings with `obj1Type`/`obj2Type` (IPCB_DrcViolation), or records
 * `{ typeName: "SMD Pad", suffix: "(CGND): TP2_1" }` (verbose check() tree). `objs` lists primitive ids.
 */
function recordDrcObjects(rec: Record<string, unknown>): DrcObjectRef[] {
  const objects: DrcObjectRef[] = [];
  for (const [idKey, typeKey] of [
    ["obj1", "obj1Type"],
    ["obj2", "obj2Type"]
  ] as const) {
    const value = rec[idKey];
    if (isRecord(value)) {
      const described = describedDrcObject(value as Record<string, unknown>);
      if (described) objects.push(described);
      continue;
    }
    const rawId = stringOrUndefined(value);
    const kind = stringOrUndefined(rec[typeKey]);
    if (!rawId && !kind) continue;
    const parsed = rawId ? parseDrcObjects(rawId) : [];
    if (parsed.length) {
      objects.push(...parsed);
      continue;
    }
    const object: DrcObjectRef = { kind: kind ?? "Object" };
    if (rawId) object.id = rawId;
    objects.push(object);
  }
  const primitiveIds = Array.isArray(rec.objs)
    ? (rec.objs as unknown[]).map(stringOrUndefined).filter((id): id is string => Boolean(id))
    : [];
  if (primitiveIds.length && primitiveIds.length === objects.length) {
    objects.forEach((object, i) => {
      object.primitiveId = primitiveIds[i];
    });
  }
  // Verbose leaves also carry the primitive ids as `errData.obj1` / `errData.obj2` strings.
  const errData = drcErrData(rec);
  if (errData && errData !== rec) {
    objects.forEach((object, i) => {
      const id = stringOrUndefined(errData[`obj${i + 1}`]);
      if (!object.primitiveId && id) object.primitiveId = id;
    });
  }
  return objects;
}

/** `{ typeName: "SMD Pad", suffix: "(CGND): TP2_1" }` → `{ kind: "SMD Pad", net: "CGND", id: "TP2_1" }`. */
function describedDrcObject(value: Record<string, unknown>): DrcObjectRef | undefined {
  const kind = pickString(value, ["typeName", "type", "kind", "name"])?.trim();
  const suffix = pickString(value, ["suffix", "text", "label"])?.trim();
  if (!kind && !suffix) return undefined;
  const object: DrcObjectRef = { kind: kind ?? "Object" };
  // Parse the suffix on its own: a kind can hold parentheses itself ("Copper Region(Filled)").
  const match = suffix?.match(/^[(（]([^()（）]*)[)）]\s*(?:[:：]\s*(.+))?$/u);
  const net = match?.[1]?.trim();
  if (net) object.net = net;
  const id = (match ? match[2] : suffix?.replace(/^[:：]\s*/, ""))?.trim();
  if (id) object.id = id;
  return object;
}

/** Record objects first; text objects add missing nets (matched by id) or are appended when new. */
function mergeDrcObjects(primary: DrcObjectRef[], fromText: DrcObjectRef[]): DrcObjectRef[] {
  const merged = primary.map((object) => ({ ...object }));
  for (const candidate of fromText) {
    const existing = candidate.id ? merged.find((object) => object.id === candidate.id) : undefined;
    if (existing) {
      if (!existing.net && candidate.net) existing.net = candidate.net;
      if (existing.kind === "Object") existing.kind = candidate.kind;
    } else if (
      !merged.some(
        (object) => object.kind === candidate.kind && object.net === candidate.net && object.id === candidate.id
      )
    ) {
      merged.push({ ...candidate });
    }
  }
  return merged;
}

function formatDrcObject(object: DrcObjectRef): string {
  return `${object.kind} (${object.net ?? ""})${object.id ? `: ${object.id}` : ""}`;
}

const NON_COPPER_LAYER_NAMES: Record<number, string> = {
  3: "TopSilkscreen",
  4: "BottomSilkscreen",
  5: "TopSolderMask",
  6: "BottomSolderMask",
  7: "TopPasteMask",
  8: "BottomPasteMask",
  9: "TopAssembly",
  10: "BottomAssembly",
  11: "BoardOutline",
  12: "Multi",
  13: "Document",
  14: "Mechanical",
  57: "Ratline",
  58: "TopStiffener",
  59: "BottomStiffener"
};

/** Default name for an `EPCB_LayerId` (used when the board's own layer names are not available). */
export function drcLayerName(layerId: number): string {
  return (
    copperLayerName(layerId) ??
    NON_COPPER_LAYER_NAMES[layerId] ??
    (layerId >= 71 && layerId <= 100 ? `Custom${layerId - 70}` : `Layer${layerId}`)
  );
}

const DRC_GROUP_KEYS = ["children", "childList", "subList", "nodes", "list"];
const DRC_RECORD_LIST_KEYS = ["items", "errors", "violations", "data"];
const DRC_LABEL_KEYS = ["title", "name", "label", "groupName", "typeName", "errorType", "ruleName", "text"];

function looksLikeDrcRecord(node: Record<string, unknown>): boolean {
  return ["obj1", "globalIndex", "explanation", "position", "layerIds"].some((key) => node[key] !== undefined);
}

/**
 * Flattens the result of `pcb_Drc.check(strict, false, true)`.
 *
 * With `includeVerboseError=true` EasyEDA returns a grouped tree whose top-level length is the number of
 * error categories, not the number of errors. Groups are records with a child array (`children`, `list`, ...);
 * everything else is a leaf, returned with the labels of the groups above it.
 */
export function flattenDrcTree(raw: unknown, maxDepth = 12): DrcTreeLeaf[] {
  const leaves: DrcTreeLeaf[] = [];
  const walk = (node: unknown, path: string[], depth: number): void => {
    if (node === null || node === undefined) return;
    if (Array.isArray(node)) {
      if (depth > maxDepth) {
        leaves.push({ path, value: node });
        return;
      }
      for (const item of node) walk(item, path, depth + 1);
      return;
    }
    if (typeof node === "string" || typeof node === "number") {
      const text = String(node).trim();
      if (text) leaves.push({ path, value: text });
      return;
    }
    if (!isRecord(node)) return;
    const rec = node as Record<string, unknown>;
    const childKey =
      depth <= maxDepth && !looksLikeDrcRecord(rec)
        ? (DRC_GROUP_KEYS.find((key) => Array.isArray(rec[key])) ??
          DRC_RECORD_LIST_KEYS.find(
            (key) =>
              Array.isArray(rec[key]) &&
              (rec[key] as unknown[]).length > 0 &&
              (rec[key] as unknown[]).every((item) => isRecord(item))
          ))
        : undefined;
    if (!childKey) {
      leaves.push({ path, value: rec });
      return;
    }
    const label = cleanDrcLabel(pickString(rec, DRC_LABEL_KEYS));
    walk(rec[childKey], label ? [...path, label] : path, depth + 1);
  };
  walk(raw, [], 0);
  return leaves;
}

/** Compact copy of a raw DRC result: deep enough to show the tree shape, small enough to return. */
export function previewDrcRaw(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (depth >= 12) return "[MaxDepth]";
  if (Array.isArray(value)) {
    const head = value.slice(0, 3).map((item) => previewDrcRaw(item, depth + 1));
    return value.length > 3 ? [...head, `... ${value.length - 3} more`] : head;
  }
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 40)) {
    if (typeof item !== "function") output[key] = previewDrcRaw(item, depth + 1);
  }
  return output;
}

/**
 * Aggregates summary counts and breakdowns by rule, category, severity, and layer.
 */
export function summarizeDrcViolations(violations: NormalizedDrcViolation[]): DrcSummary {
  const byRule: Record<string, number> = {};
  const byCategory: Record<string, number> = {};
  const byLayer: Record<string, number> = {};
  let errors = 0;
  let warnings = 0;

  for (const v of violations) {
    if (v.severity === "error") {
      errors++;
    } else {
      warnings++;
    }
    byRule[v.rule] = (byRule[v.rule] ?? 0) + 1;
    byCategory[v.category] = (byCategory[v.category] ?? 0) + 1;
    if (v.layer) {
      byLayer[v.layer] = (byLayer[v.layer] ?? 0) + 1;
    }
  }

  const topViolatedRules = Object.entries(byRule)
    .map(([rule, count]) => ({ rule, count }))
    .sort((a, b) => b.count - a.count);

  return {
    totalViolations: violations.length,
    errors,
    warnings,
    byRule,
    byCategory,
    bySeverity: { error: errors, warning: warnings },
    byLayer,
    topViolatedRules
  };
}

/**
 * Filters violations by severity and rule/category and limits results.
 */
export function filterAndLimitViolations(
  violations: NormalizedDrcViolation[],
  options: { severity?: string; rule?: string; limit?: number }
): {
  filtered: NormalizedDrcViolation[];
  totalMatches: number;
  warnings: string[];
} {
  const severityFilter = (options.severity ?? "all").toLowerCase();
  const ruleFilter = options.rule?.trim().toLowerCase();
  const limit = options.limit && options.limit > 0 ? options.limit : 100;
  const warnings: string[] = [];

  let result = violations;

  if (severityFilter === "error" || severityFilter === "warning") {
    result = result.filter((v) => v.severity === severityFilter);
  }

  if (ruleFilter) {
    result = result.filter(
      (v) =>
        v.rule.toLowerCase().includes(ruleFilter) ||
        v.category.toLowerCase().includes(ruleFilter) ||
        (v.ruleName?.toLowerCase().includes(ruleFilter) ?? false) ||
        (v.errorType?.toLowerCase().includes(ruleFilter) ?? false) ||
        v.message.toLowerCase().includes(ruleFilter)
    );
  }

  const totalMatches = result.length;

  if (result.length > limit) {
    warnings.push(`Violations output truncated to ${limit} items (total matching: ${totalMatches}).`);
    result = result.slice(0, limit);
  }

  return {
    filtered: result,
    totalMatches,
    warnings
  };
}
