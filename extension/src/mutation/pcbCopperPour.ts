/**
 * Copper pour support built on the official EasyEDA Pro extension API.
 *
 * Verified against the official type definitions, npm package `@jlceda/pro-api-types@0.4.33`
 * (`index.d.ts`, published by JLCEDA):
 *
 * - `eda.pcb_PrimitivePour` (class `PCB_PrimitivePour`):
 *   - `create(net, layer, complexPolygon, pourFillMethod?, preserveSilos?, pourName?, pourPriority?, lineWidth?, primitiveLock?)`
 *   - `modify(primitiveId, IPCB_PrimitivePourModifyOptions)`, `delete(ids)`, `get(id | ids)`
 *   - `getAll(net?, layer?, primitiveLock?)`
 *   - `rebuildCopperRegions(ids?)` (EDA v5+), `rebuildAllCopperRegions()` and `rebuildCopperRegionsByLayer(layer | layers)` (EDA v4.1.103+)
 * - `IPCB_PrimitivePour.getState_*`: PrimitiveId, Net, Layer, ComplexPolygon, PourFillMethod, PreserveSilos,
 *   PourName, PourPriority, LineWidth, PrimitiveLock, plus `rebuildCopperRegion()`.
 * - `eda.pcb_PrimitivePoured` (class `PCB_PrimitivePoured`): `getAll()`, `delete(ids)`; the generated copper of a pour,
 *   linked by `IPCB_PrimitivePoured.getState_PourPrimitiveId()`.
 * - `eda.pcb_PrimitiveFill` (class `PCB_PrimitiveFill`): `create(layer, complexPolygon, net?, fillMode?, lineWidth?, primitiveLock?)`,
 *   `modify(id, IPCB_PrimitiveFillModifyOptions)`, `delete(ids)`, `getAll(layer?, net?, primitiveLock?)`.
 * - `eda.pcb_MathPolygon.createPolygon(TPCB_PolygonSourceArray): IPCB_Polygon | undefined`; `IPCB_Polygon.getSource()`.
 * - `EPCB_PrimitivePourFillMethod`: `'solid' | '90grid' | '45grid'`. `EPCB_PrimitiveFillMode`: `SOLID = 0`, `MESH = 1`.
 * - `EPCB_LayerId`: TOP = 1, BOTTOM = 2, INNER_1..INNER_30 = 15..44.
 *
 * Coordinates: PCB canvas units are mil. Primitive positions (tracks, pads, vias) use a Cartesian frame with Y up,
 * which is what the bridge reports everywhere else. `TPCB_PolygonSourceArray` uses the SVG frame with Y down
 * (documented on the type), so Y is negated when converting between bridge points and polygon sources.
 *
 * There is no clearance argument on pours: pour clearance comes from the DRC rule set.
 */
import { apiError, isRecord, numeric, optionalCall, sanitize, stringOrUndefined, toArray } from "../helpers.js";
import type { EasyEdaApi } from "../types.js";

export type CopperZoneKind = "pour" | "fill" | "legacy";
export type PourFillMethod = "solid" | "90grid" | "45grid";

export interface Point {
  x: number;
  y: number;
}

export interface ZoneBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

export interface NormalizedCopperZone {
  primitiveId: string;
  kind?: CopperZoneKind;
  net?: string;
  layer: string | number;
  layerName?: string;
  clearance?: number;
  fillType?: string;
  isPoured?: boolean;
  preserveSilos?: boolean;
  pourName?: string;
  pourPriority?: number;
  lineWidth?: number;
  points: Point[];
  vertexCount: number;
  bounds: ZoneBounds;
  locked?: boolean;
  polygonSource?: unknown;
  raw?: Record<string, unknown>;
}

export interface ZoneFillSpec {
  kind: "pour" | "fill";
  pourFillMethod?: PourFillMethod;
  fillMode?: number;
}

export interface CopperZoneCreateOptions {
  pourName?: string;
  pourPriority?: number;
  preserveSilos?: boolean;
  lineWidth?: number;
  primitiveLock?: boolean;
  /** Refill the new pour right after creating it. Default true. */
  rebuild?: boolean;
}

export interface CopperZoneModifyPlan {
  net?: string;
  layer?: number;
  points?: Point[];
  pourFillMethod?: PourFillMethod;
  fillMode?: number;
  preserveSilos?: boolean;
  pourName?: string;
  pourPriority?: number;
  lineWidth?: number;
  primitiveLock?: boolean;
  rebuild: boolean;
}

export interface RebuildSummary {
  method: string;
  pouredCount: number;
  poured: Array<{ pourPrimitiveId?: string; layer?: unknown; fillCount: number }>;
  /** Poured copper without a pour frame: inner plane copper (`IPCB_PrimitivePoured.pourPrimitiveId` is undefined). */
  planePouredCount: number;
  /** Whether the API used also refills inner plane copper (`rebuildCopperRegions` does not). */
  includesPlanes: boolean;
}

export const CLEARANCE_NOT_APPLIED =
  "clearance is not a pour property in the EasyEDA Pro API; pour clearance comes from the DRC rule set, so the value was not applied.";

export const COORDINATE_NOTE =
  "Coordinates are native PCB units (mil), Cartesian with Y up, the same frame as tracks, pads and vias.";

const FILL_MODE_NAMES: Record<number, string> = { 0: "solid", 1: "mesh", 2: "innerElectricalLayer" };

/** Calls a `getState_*` style getter when it exists, ignoring errors. */
export function readState(obj: unknown, getter: string): unknown {
  if (!obj || typeof obj !== "object") return undefined;
  const fn = (obj as Record<string, unknown>)[getter];
  if (typeof fn !== "function") return undefined;
  try {
    return (fn as () => unknown).call(obj);
  } catch {
    return undefined;
  }
}

export function computeBounds(points: Point[]): ZoneBounds {
  if (points.length === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 };
  }
  const minX = Math.min(...points.map((p) => p.x));
  const maxX = Math.max(...points.map((p) => p.x));
  const minY = Math.min(...points.map((p) => p.y));
  const maxY = Math.max(...points.map((p) => p.y));
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: Number((maxX - minX).toFixed(4)),
    height: Number((maxY - minY).toFixed(4))
  };
}

export function hasNativePourApi(eda: EasyEdaApi): boolean {
  return Boolean(eda.pcb_PrimitivePour?.create && eda.pcb_MathPolygon?.createPolygon);
}

export function hasNativeFillApi(eda: EasyEdaApi): boolean {
  return Boolean(eda.pcb_PrimitiveFill?.create && eda.pcb_MathPolygon?.createPolygon);
}

export function isCopperLayerId(id: unknown): id is number {
  return typeof id === "number" && (id === 1 || id === 2 || (Number.isInteger(id) && id >= 15 && id <= 44));
}

export function copperLayerName(layer: unknown): string | undefined {
  if (layer === 1) return "TopLayer";
  if (layer === 2) return "BottomLayer";
  if (isCopperLayerId(layer)) return `Inner${layer - 14}`;
  return undefined;
}

/** Resolves a copper layer name or id to an `EPCB_LayerId`, or `undefined` when it is not a copper layer. */
export function tryResolveCopperLayer(raw: unknown): number | undefined {
  if (typeof raw === "number") return isCopperLayerId(raw) ? raw : undefined;
  if (typeof raw !== "string") return undefined;
  const key = raw
    .trim()
    .toLowerCase()
    .replace(/[\s_-]/g, "");
  if (!key) return undefined;
  if (["top", "toplayer", "f.cu", "fcu", "topcopper"].includes(key)) return 1;
  if (["bottom", "bottomlayer", "b.cu", "bcu", "bottomcopper", "bot"].includes(key)) return 2;
  const inner = key.match(/^(?:inner|innerlayer|in|mid|midlayer)(\d{1,2})(?:\.?cu)?$/);
  if (inner) {
    const n = Number(inner[1]);
    return n >= 1 && n <= 30 ? 14 + n : undefined;
  }
  if (/^\d+$/.test(key)) {
    const id = Number(key);
    return isCopperLayerId(id) ? id : undefined;
  }
  return undefined;
}

export interface BoardCopperLayer {
  id: number;
  name: string;
  /** `EPCB_LayerType.INTERNAL_ELECTRICAL` (`'PLANE'`): an inner plane layer, filled by plane zones. */
  plane: boolean;
}

/**
 * Copper layers in use on the board, from `pcb_Layer.getAllLayers()` (`IPCB_LayerItem { id, name, type, layerStatus }`).
 * Layers with `layerStatus` 0 (`NOT_USED`) are skipped. Empty when the API is missing or fails.
 */
export async function readBoardCopperLayers(eda: EasyEdaApi): Promise<BoardCopperLayer[]> {
  const layers = toArray(await optionalCall(() => eda.pcb_Layer?.getAllLayers?.()));
  const result: BoardCopperLayer[] = [];
  for (const layer of layers) {
    if (!isRecord(layer)) continue;
    const item = layer as Record<string, unknown>;
    const id = numeric(item.id ?? item.layerId);
    if (id === undefined || !isCopperLayerId(id)) continue;
    if (numeric(item.layerStatus) === 0) continue;
    const name = stringOrUndefined(item.name ?? item.layerName) ?? copperLayerName(id) ?? `Layer${id}`;
    const type = String(item.type ?? item.layerType ?? "").toUpperCase();
    result.push({ id, name, plane: type === "PLANE" });
  }
  return result;
}

/** `Inner1 "GND" (layer 15)`, or `Inner1 (layer 15)` when the board keeps the default name. */
export function describeCopperLayer(id: number, boardLayers: BoardCopperLayer[] = []): string {
  const fallback = copperLayerName(id) ?? `Layer${id}`;
  const name = boardLayers.find((layer) => layer.id === id)?.name;
  return name && name !== fallback ? `${fallback} "${name}" (layer ${id})` : `${fallback} (layer ${id})`;
}

/**
 * Resolves one or more copper layers for a refill: a layer id, a name ('Inner1', 'BottomLayer', or the board's own
 * layer name such as 'GND'), a comma-separated list of those, or 'planes' for every inner plane layer.
 */
export function resolveCopperLayers(raw: unknown, boardLayers: BoardCopperLayer[]): number[] {
  const tokens =
    typeof raw === "string"
      ? raw
          .split(/[,;]/)
          .map((token) => token.trim())
          .filter(Boolean)
      : [raw];
  const ids: number[] = [];
  const add = (id: number) => {
    if (!ids.includes(id)) ids.push(id);
  };
  for (const token of tokens) {
    if (typeof token === "string" && /^(?:all)?planes?$/i.test(token.replace(/[\s_-]/g, ""))) {
      const planes = boardLayers.filter((layer) => layer.plane);
      if (!planes.length) {
        throw apiError(
          "not_found",
          "This PCB has no inner plane layers (pcb_Layer.getAllLayers lists none of type 'PLANE')."
        );
      }
      planes.forEach((layer) => add(layer.id));
      continue;
    }
    const id =
      tryResolveCopperLayer(token) ??
      (typeof token === "string"
        ? boardLayers.find((layer) => layer.name.toLowerCase() === token.toLowerCase())?.id
        : undefined);
    if (id === undefined) {
      const known = boardLayers.map((layer) => describeCopperLayer(layer.id, boardLayers)).join(", ");
      throw apiError(
        "invalid_parameters",
        `Layer '${String(token)}' is not a copper layer. Use a layer id, 'TopLayer', 'BottomLayer', 'Inner1'..'Inner30', ` +
          `a board layer name, or 'planes'${known ? ` (board copper layers: ${known})` : ""}.`
      );
    }
    add(id);
  }
  return ids;
}

export function resolveCopperLayer(raw: unknown, fallback = 1): number {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const id = tryResolveCopperLayer(raw);
  if (id === undefined) {
    throw apiError(
      "invalid_parameters",
      `Layer '${String(raw)}' is not a copper layer. Use 1/'TopLayer', 2/'BottomLayer', or an inner layer ('Inner1'..'Inner30' = layer ids 15..44).`
    );
  }
  return id;
}

/** Maps the bridge's `fillType` onto a pour fill method or a static fill. */
export function resolveZoneFill(fillType: unknown): ZoneFillSpec {
  const key =
    typeof fillType === "string"
      ? fillType
          .trim()
          .toLowerCase()
          .replace(/[\s_-]/g, "")
      : "";
  if (!key || ["solid", "full", "solidpour"].includes(key)) return { kind: "pour", pourFillMethod: "solid" };
  if (["grid", "90grid", "grid90", "hatch", "hatched", "hatch90", "hatched90", "mesh"].includes(key)) {
    return { kind: "pour", pourFillMethod: "90grid" };
  }
  if (["45grid", "grid45", "hatch45", "hatched45", "diagonal", "diagonalhatch"].includes(key)) {
    return { kind: "pour", pourFillMethod: "45grid" };
  }
  if (["fill", "static", "staticfill", "solidfill", "fillsolid"].includes(key)) return { kind: "fill", fillMode: 0 };
  if (key === "none") {
    throw apiError(
      "invalid_parameters",
      "fillType 'none' is not supported: EasyEDA Pro pours are always filled. Use 'solid', '90grid' (hatched) or '45grid', or 'fill' for a static copper fill."
    );
  }
  throw apiError(
    "invalid_parameters",
    `Unknown fillType '${String(fillType)}'. Use 'solid', '90grid' (alias 'grid', 'hatched'), '45grid', or 'fill' for a static copper fill.`
  );
}

function flipY(y: number): number {
  return y === 0 ? 0 : -y;
}

/** Converts Cartesian bridge points into a `TPCB_PolygonSourceArray` (SVG frame, Y down). */
export function pointsToPolygonSource(points: Point[]): Array<string | number> {
  const ring = [...points];
  if (ring.length > 1) {
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (first.x === last.x && first.y === last.y) ring.pop();
  }
  const source: Array<string | number> = [];
  ring.forEach((p, index) => {
    source.push(p.x, flipY(p.y));
    if (index === 0) source.push("L");
  });
  return source;
}

function toNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

/** Converts a `TPCB_PolygonSourceArray` (or a complex polygon's first ring) into Cartesian points. */
export function polygonSourceToPoints(source: unknown): Point[] {
  let tokens: unknown[] = Array.isArray(source) ? source : [];
  if (tokens.length > 0 && Array.isArray(tokens[0])) tokens = tokens[0] as unknown[];
  const svg: Point[] = [];

  const head = typeof tokens[0] === "string" ? tokens[0].toUpperCase() : undefined;
  if (head === "R") {
    const [x, y, w, h] = tokens.slice(1, 5).map(toNumber);
    if (x !== undefined && y !== undefined && w !== undefined && h !== undefined) {
      svg.push({ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h });
    }
  } else if (head === "CIRCLE") {
    const [cx, cy, r] = tokens.slice(1, 4).map(toNumber);
    if (cx !== undefined && cy !== undefined && r !== undefined) {
      for (let i = 0; i < 16; i++) {
        const a = (i / 16) * 2 * Math.PI;
        svg.push({ x: Number((cx + r * Math.cos(a)).toFixed(4)), y: Number((cy + r * Math.sin(a)).toFixed(4)) });
      }
    }
  } else {
    let mode = "L";
    let i = 0;
    while (i < tokens.length) {
      const token = tokens[i];
      if (typeof token === "string" && toNumber(token) === undefined) {
        mode = token.toUpperCase();
        i += 1;
        continue;
      }
      if (mode === "ARC" || mode === "CARC") {
        const endX = toNumber(tokens[i + 1]);
        const endY = toNumber(tokens[i + 2]);
        if (endX === undefined || endY === undefined) break;
        svg.push({ x: endX, y: endY });
        i += 3;
      } else if (mode === "C") {
        const endX = toNumber(tokens[i + 4]);
        const endY = toNumber(tokens[i + 5]);
        if (endX === undefined || endY === undefined) break;
        svg.push({ x: endX, y: endY });
        i += 6;
      } else {
        const x = toNumber(tokens[i]);
        const y = toNumber(tokens[i + 1]);
        if (x === undefined || y === undefined) break;
        svg.push({ x, y });
        i += 2;
      }
    }
    if (svg.length > 1) {
      const first = svg[0];
      const last = svg[svg.length - 1];
      if (first.x === last.x && first.y === last.y) svg.pop();
    }
  }

  return svg.map((p) => ({ x: p.x, y: flipY(p.y) }));
}

/** Reads the source array out of an `IPCB_Polygon` / `IPCB_ComplexPolygon` or plain data. */
export function polygonObjectSource(polygon: unknown): unknown {
  if (!polygon) return undefined;
  if (Array.isArray(polygon)) return polygon;
  if (typeof polygon !== "object") return undefined;
  const record = polygon as Record<string, unknown>;
  for (const getter of ["getSource", "getSourceStrictComplex"]) {
    if (typeof record[getter] === "function") {
      try {
        const value = (record[getter] as () => unknown).call(polygon);
        if (value !== undefined && value !== null) return value;
      } catch {
        // try the next representation
      }
    }
  }
  return record.polygon ?? record.complexPolygon ?? record.source;
}

/** Builds an `IPCB_Polygon` for Cartesian bridge points with `eda.pcb_MathPolygon.createPolygon`. */
export async function buildPolygon(
  eda: EasyEdaApi,
  points: Point[]
): Promise<{ polygon: unknown; source: Array<string | number> }> {
  if (!eda.pcb_MathPolygon?.createPolygon) {
    throw apiError(
      "api_unavailable",
      "EasyEDA Pro API eda.pcb_MathPolygon.createPolygon is unavailable in this context."
    );
  }
  if (points.length < 3) {
    throw apiError("invalid_parameters", "A copper zone outline needs at least 3 vertices.");
  }
  const source = pointsToPolygonSource(points);
  const polygon = await eda.pcb_MathPolygon.createPolygon(source);
  if (!polygon) {
    throw apiError(
      "invalid_parameters",
      "EasyEDA rejected the zone outline (pcb_MathPolygon.createPolygon returned nothing). Check for self-intersections or repeated vertices.",
      { polygonSource: source }
    );
  }
  return { polygon, source };
}

function fillTypeName(kind: CopperZoneKind, value: unknown): string | undefined {
  if (kind === "fill") {
    const mode = numeric(value);
    return mode === undefined ? "solid" : (FILL_MODE_NAMES[mode] ?? String(mode));
  }
  return stringOrUndefined(value);
}

export function normalizeNativeZone(
  raw: unknown,
  kind: "pour" | "fill",
  options: { pouredPourIds?: Set<string>; includeRaw?: boolean } = {}
): NormalizedCopperZone | null {
  if (!raw || typeof raw !== "object") return null;
  const primitiveId = stringOrUndefined(readState(raw, "getState_PrimitiveId"));
  if (!primitiveId) return null;

  const rawLayer = readState(raw, "getState_Layer");
  const layer = numeric(rawLayer) ?? (stringOrUndefined(rawLayer) as string | undefined) ?? 1;
  const polygonSource = polygonObjectSource(readState(raw, "getState_ComplexPolygon"));
  const points = polygonSourceToPoints(polygonSource);
  const lockState = readState(raw, "getState_PrimitiveLock");

  const zone: NormalizedCopperZone = {
    primitiveId,
    kind,
    net: stringOrUndefined(readState(raw, "getState_Net")),
    layer,
    layerName: copperLayerName(layer),
    fillType:
      fillTypeName(kind, readState(raw, kind === "pour" ? "getState_PourFillMethod" : "getState_FillMode")) ?? "solid",
    isPoured: kind === "fill" ? true : options.pouredPourIds ? options.pouredPourIds.has(primitiveId) : undefined,
    lineWidth: numeric(readState(raw, "getState_LineWidth")),
    points,
    vertexCount: points.length,
    bounds: computeBounds(points),
    locked: typeof lockState === "boolean" ? lockState : undefined
  };

  if (kind === "pour") {
    const preserveSilos = readState(raw, "getState_PreserveSilos");
    if (typeof preserveSilos === "boolean") zone.preserveSilos = preserveSilos;
    zone.pourName = stringOrUndefined(readState(raw, "getState_PourName"));
    zone.pourPriority = numeric(readState(raw, "getState_PourPriority"));
  }

  if (options.includeRaw) {
    zone.polygonSource = sanitize(polygonSource);
    zone.raw = sanitize(raw) as Record<string, unknown>;
  }
  return zone;
}

async function collectPouredPourIds(eda: EasyEdaApi): Promise<Set<string> | undefined> {
  if (!eda.pcb_PrimitivePoured?.getAll) return undefined;
  const poured = await optionalCall(() => eda.pcb_PrimitivePoured.getAll());
  if (poured === undefined) return undefined;
  const ids = new Set<string>();
  for (const item of toArray(poured)) {
    const id = stringOrUndefined(readState(item, "getState_PourPrimitiveId"));
    if (id) ids.add(id);
  }
  return ids;
}

/**
 * Layer of a poured-copper primitive, matched by its own id or its pour frame id. Plane zones are not exposed as
 * primitives, but their poured copper is (without a pour frame id). `undefined` when nothing matches.
 */
export async function findPouredCopperLayer(eda: EasyEdaApi, primitiveId: string): Promise<number | undefined> {
  if (!eda.pcb_PrimitivePoured?.getAll) return undefined;
  const id = primitiveId.toLowerCase();
  for (const item of toArray(await optionalCall(() => eda.pcb_PrimitivePoured.getAll()))) {
    const ownId = stringOrUndefined(readState(item, "getState_PrimitiveId"))?.toLowerCase();
    const pourId = stringOrUndefined(readState(item, "getState_PourPrimitiveId"))?.toLowerCase();
    if (ownId !== id && pourId !== id) continue;
    const layer = numeric(readState(item, "getState_Layer"));
    if (isCopperLayerId(layer)) return layer;
  }
  return undefined;
}

/**
 * Warning for a via change on a board with inner plane layers: EasyEDA does not refill plane copper when a via is
 * placed, moved or deleted, so the plane can short the via (DRC "Plane Zone to Via", "Hole to Plane Zone").
 */
export async function planeRefillAdvice(
  eda: EasyEdaApi
): Promise<{ planeLayers: Array<{ id: number; name: string }>; warning: string } | undefined> {
  const boardLayers = await readBoardCopperLayers(eda);
  const planes = boardLayers.filter((layer) => layer.plane);
  if (!planes.length) return undefined;
  const names = planes.map((layer) => describeCopperLayer(layer.id, boardLayers)).join(", ");
  return {
    planeLayers: planes.map(({ id, name }) => ({ id, name })),
    warning:
      `Plane copper on ${names} is not refilled after a via change, so a plane of another net can still touch this via ` +
      `(DRC "Plane Zone to Via" / "Hole to Plane Zone", a short in the Gerbers). Refill it with ` +
      `easyeda_prepare_copper_keepout { entity: "copperZone", action: "rebuild", layer: "planes" }.`
  };
}

/**
 * Lists pours and copper-layer fills through the native API.
 * Returns `null` when neither `pcb_PrimitivePour.getAll` nor `pcb_PrimitiveFill.getAll` exists.
 */
export async function listNativeCopperZones(
  eda: EasyEdaApi,
  includeRaw = false
): Promise<NormalizedCopperZone[] | null> {
  const pourApi = eda.pcb_PrimitivePour;
  const fillApi = eda.pcb_PrimitiveFill;
  if (!pourApi?.getAll && !fillApi?.getAll) return null;

  const zones: NormalizedCopperZone[] = [];
  if (pourApi?.getAll) {
    const pours = toArray(await pourApi.getAll());
    const pouredPourIds = await collectPouredPourIds(eda);
    for (const pour of pours) {
      const zone = normalizeNativeZone(pour, "pour", { pouredPourIds, includeRaw });
      if (zone) zones.push(zone);
    }
  }
  if (fillApi?.getAll) {
    const fills = toArray(await optionalCall(() => fillApi.getAll()));
    for (const fill of fills) {
      const zone = normalizeNativeZone(fill, "fill", { includeRaw });
      if (zone && isCopperLayerId(zone.layer)) zones.push(zone);
    }
  }
  return zones;
}

/**
 * Checks that a net exists on the PCB. EasyEDA rejects a pour whose net is empty or unknown.
 * Skips the check when the net list cannot be read.
 */
export async function assertNetExists(eda: EasyEdaApi, net: string): Promise<void> {
  const netApi = eda.pcb_Net;
  const names = await optionalCall(() =>
    netApi?.getAllNetsName ? netApi.getAllNetsName() : netApi?.getAllNetName ? netApi.getAllNetName() : undefined
  );
  if (!Array.isArray(names) || names.length === 0) return;
  const list = names.map(String);
  if (list.includes(net)) return;
  const caseMatch = list.find((name) => name.toLowerCase() === net.toLowerCase());
  if (caseMatch) {
    throw apiError(
      "invalid_parameters",
      `Net '${net}' not found on the PCB. Did you mean '${caseMatch}'? Net names are case-sensitive.`
    );
  }
  throw apiError(
    "not_found",
    `Net '${net}' does not exist on the PCB. EasyEDA Pro only accepts an existing net for a copper pour.`
  );
}

function optionalBoolean(value: unknown, key: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw apiError("invalid_parameters", `'${key}' must be a boolean.`);
  return value;
}

function optionalPositive(value: unknown, key: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw apiError("invalid_parameters", `'${key}' must be a positive number.`);
  }
  return value;
}

function optionalPriority(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw apiError("invalid_parameters", "'pourPriority' must be an integer >= 0 (0 pours first).");
  }
  return value;
}

const CREATE_OPTION_KEYS = [
  "fillType",
  "pourName",
  "pourPriority",
  "preserveSilos",
  "lineWidth",
  "primitiveLock",
  "locked",
  "rebuild"
];

/** Parses the extra create options a caller can pass in `properties` (the server schema forwards it as-is). */
export function parseCreateOptions(properties: unknown, kind: "pour" | "fill"): CopperZoneCreateOptions {
  if (properties === undefined || properties === null) return { rebuild: kind === "pour" };
  if (!isRecord(properties)) throw apiError("invalid_parameters", "'properties' must be an object.");
  const unknownKeys = Object.keys(properties).filter((key) => !CREATE_OPTION_KEYS.includes(key));
  if (unknownKeys.length > 0) {
    throw apiError(
      "invalid_parameters",
      `Unsupported copper zone create option(s): ${unknownKeys.join(", ")}. Supported in 'properties': ${CREATE_OPTION_KEYS.join(", ")}.`
    );
  }
  const options: CopperZoneCreateOptions = {
    lineWidth: optionalPositive(properties.lineWidth, "lineWidth"),
    primitiveLock: optionalBoolean(properties.primitiveLock ?? properties.locked, "primitiveLock")
  };
  if (kind === "pour") {
    if (properties.pourName !== undefined && typeof properties.pourName !== "string") {
      throw apiError("invalid_parameters", "'pourName' must be a string.");
    }
    options.pourName = stringOrUndefined(properties.pourName);
    options.pourPriority = optionalPriority(properties.pourPriority);
    options.preserveSilos = optionalBoolean(properties.preserveSilos, "preserveSilos");
    options.rebuild = optionalBoolean(properties.rebuild, "rebuild") ?? true;
  } else {
    const pourOnly = ["pourName", "pourPriority", "preserveSilos", "rebuild"].filter(
      (key) => properties[key] !== undefined
    );
    if (pourOnly.length > 0) {
      throw apiError(
        "invalid_parameters",
        `Option(s) ${pourOnly.join(", ")} apply to pours only, not to a static fill.`
      );
    }
    options.rebuild = false;
  }
  for (const key of Object.keys(options) as Array<keyof CopperZoneCreateOptions>) {
    if (options[key] === undefined) delete options[key];
  }
  return options;
}

const MODIFY_KEYS = [
  "net",
  "layer",
  "points",
  "fillType",
  "clearance",
  "preserveSilos",
  "pourName",
  "pourPriority",
  "lineWidth",
  "primitiveLock",
  "locked",
  "rebuild"
];

/** Validates a modify request for a native pour or fill and maps it onto the API's modify options. */
export function buildModifyPlan(
  kind: "pour" | "fill",
  properties: Record<string, unknown>,
  parsePointList: (raw: unknown) => Point[]
): { plan: CopperZoneModifyPlan; warnings: string[] } {
  const unknownKeys = Object.keys(properties).filter((key) => !MODIFY_KEYS.includes(key));
  if (unknownKeys.length > 0) {
    throw apiError(
      "invalid_parameters",
      `Unsupported copper zone property(ies): ${unknownKeys.join(", ")}. Supported: ${MODIFY_KEYS.join(", ")}.`
    );
  }
  const warnings: string[] = [];
  const plan: CopperZoneModifyPlan = { rebuild: false };

  if (properties.net !== undefined) {
    const net = stringOrUndefined(properties.net);
    if (!net && kind === "pour") throw apiError("invalid_parameters", "A pour needs a non-empty 'net'.");
    plan.net = net ?? "";
  }
  if (properties.layer !== undefined) plan.layer = resolveCopperLayer(properties.layer);
  if (properties.points !== undefined) {
    const points = parsePointList(properties.points);
    if (points.length < 3) throw apiError("invalid_parameters", "'points' needs at least 3 vertices.");
    plan.points = points;
  }
  if (properties.fillType !== undefined) {
    const spec = resolveZoneFill(properties.fillType);
    if (spec.kind !== kind) {
      throw apiError(
        "invalid_parameters",
        `Cannot turn a ${kind} into a ${spec.kind} with modify. Delete it and create a new copper zone instead.`
      );
    }
    if (kind === "pour") plan.pourFillMethod = spec.pourFillMethod;
    else plan.fillMode = spec.fillMode;
  }
  if (properties.clearance !== undefined) warnings.push(CLEARANCE_NOT_APPLIED);
  plan.lineWidth = optionalPositive(properties.lineWidth, "lineWidth");
  plan.primitiveLock = optionalBoolean(properties.primitiveLock ?? properties.locked, "primitiveLock");

  const pourOnly = ["preserveSilos", "pourName", "pourPriority", "rebuild"].filter(
    (key) => properties[key] !== undefined
  );
  if (kind === "fill" && pourOnly.length > 0) {
    throw apiError(
      "invalid_parameters",
      `Property(ies) ${pourOnly.join(", ")} apply to pours only, not to a static fill.`
    );
  }
  if (kind === "pour") {
    plan.preserveSilos = optionalBoolean(properties.preserveSilos, "preserveSilos");
    if (properties.pourName !== undefined) {
      if (typeof properties.pourName !== "string") throw apiError("invalid_parameters", "'pourName' must be a string.");
      plan.pourName = properties.pourName;
    }
    plan.pourPriority = optionalPriority(properties.pourPriority);
    const geometryChanged =
      plan.net !== undefined ||
      plan.layer !== undefined ||
      plan.points !== undefined ||
      plan.pourFillMethod !== undefined ||
      plan.preserveSilos !== undefined ||
      plan.pourPriority !== undefined;
    plan.rebuild = optionalBoolean(properties.rebuild, "rebuild") ?? geometryChanged;
  }

  for (const key of Object.keys(plan) as Array<keyof CopperZoneModifyPlan>) {
    if (plan[key] === undefined) delete plan[key];
  }
  const changes = Object.keys(plan).filter((key) => key !== "rebuild");
  if (changes.length === 0 && !plan.rebuild) {
    throw apiError(
      "invalid_parameters",
      "Nothing to change: 'clearance' is not settable on EasyEDA Pro copper zones (it comes from the DRC rules)."
    );
  }
  return { plan, warnings };
}

/** Drops trailing `undefined` arguments so EasyEDA applies its own defaults. */
export function trimTrailingUndefined(args: unknown[]): unknown[] {
  const out = [...args];
  while (out.length > 0 && out[out.length - 1] === undefined) out.pop();
  return out;
}

export async function createNativeZone(
  eda: EasyEdaApi,
  input: {
    kind: "pour" | "fill";
    net?: string;
    layer: number;
    points: Point[];
    pourFillMethod?: PourFillMethod;
    fillMode?: number;
    options: CopperZoneCreateOptions;
  }
): Promise<{ created: unknown; createdId: string; method: string; polygonSource: Array<string | number> }> {
  const { polygon, source } = await buildPolygon(eda, input.points);
  const o = input.options;
  let created: unknown;
  let method: string;
  if (input.kind === "pour") {
    if (!eda.pcb_PrimitivePour?.create) {
      throw apiError("api_unavailable", "EasyEDA Pro API eda.pcb_PrimitivePour.create is unavailable in this context.");
    }
    const args = trimTrailingUndefined([
      input.net,
      input.layer,
      polygon,
      input.pourFillMethod ?? "solid",
      o.preserveSilos,
      o.pourName,
      o.pourPriority,
      o.lineWidth,
      o.primitiveLock
    ]);
    created = await eda.pcb_PrimitivePour.create(...args);
    method = "pcb_PrimitivePour.create";
  } else {
    if (!eda.pcb_PrimitiveFill?.create) {
      throw apiError("api_unavailable", "EasyEDA Pro API eda.pcb_PrimitiveFill.create is unavailable in this context.");
    }
    const args = trimTrailingUndefined([
      input.layer,
      polygon,
      input.net,
      input.fillMode ?? 0,
      o.lineWidth,
      o.primitiveLock
    ]);
    created = await eda.pcb_PrimitiveFill.create(...args);
    method = "pcb_PrimitiveFill.create";
  }

  const createdId = stringOrUndefined(
    readState(created, "getState_PrimitiveId") ?? (typeof created === "string" ? created : undefined)
  );
  if (!created || !createdId) {
    throw apiError("create_failed", `${method} returned no primitive; EasyEDA did not create the copper zone.`, {
      polygonSource: source
    });
  }
  return { created, createdId, method, polygonSource: source };
}

export async function modifyNativeZone(
  eda: EasyEdaApi,
  kind: "pour" | "fill",
  zoneId: string,
  plan: CopperZoneModifyPlan
): Promise<{ method: string; polygonSource?: Array<string | number> }> {
  const options: Record<string, unknown> = {};
  let polygonSource: Array<string | number> | undefined;
  if (plan.points) {
    const built = await buildPolygon(eda, plan.points);
    options.complexPolygon = built.polygon;
    polygonSource = built.source;
  }
  for (const key of ["net", "layer", "lineWidth", "primitiveLock"] as const) {
    if (plan[key] !== undefined) options[key] = plan[key];
  }
  if (kind === "pour") {
    for (const key of ["pourFillMethod", "preserveSilos", "pourName", "pourPriority"] as const) {
      if (plan[key] !== undefined) options[key] = plan[key];
    }
  } else if (plan.fillMode !== undefined) {
    options.fillMode = plan.fillMode;
  }

  const apiName = kind === "pour" ? "pcb_PrimitivePour" : "pcb_PrimitiveFill";
  if (!eda[apiName]?.modify) {
    throw apiError("api_unavailable", `EasyEDA Pro API eda.${apiName}.modify is unavailable in this context.`);
  }
  if (Object.keys(options).length > 0) {
    const result = await eda[apiName].modify(zoneId, options);
    if (result === undefined || result === null || result === false) {
      throw apiError(
        "modify_failed",
        `eda.${apiName}.modify returned no primitive; EasyEDA did not apply the change.`,
        {
          polygonSource
        }
      );
    }
  }
  return { method: `${apiName}.modify`, polygonSource };
}

export async function deleteNativeZone(
  eda: EasyEdaApi,
  kind: "pour" | "fill",
  zoneId: string
): Promise<{ method: string; orphanPouredRemoved: number }> {
  const apiName = kind === "pour" ? "pcb_PrimitivePour" : "pcb_PrimitiveFill";
  if (!eda[apiName]?.delete) {
    throw apiError("api_unavailable", `EasyEDA Pro API eda.${apiName}.delete is unavailable in this context.`);
  }
  const ok = await eda[apiName].delete([zoneId]);
  if (ok === false) {
    throw apiError("delete_failed", `eda.${apiName}.delete reported failure for '${zoneId}'.`);
  }

  // Remove generated copper that still points at the deleted pour.
  let orphanPouredRemoved = 0;
  if (kind === "pour" && eda.pcb_PrimitivePoured?.getAll && eda.pcb_PrimitivePoured?.delete) {
    const poured = toArray(await optionalCall(() => eda.pcb_PrimitivePoured.getAll()));
    const orphanIds = poured
      .filter((item) => stringOrUndefined(readState(item, "getState_PourPrimitiveId")) === zoneId)
      .map((item) => stringOrUndefined(readState(item, "getState_PrimitiveId")))
      .filter((id): id is string => Boolean(id));
    if (orphanIds.length > 0) {
      const removed = await optionalCall(() => eda.pcb_PrimitivePoured.delete(orphanIds));
      if (removed !== false && removed !== undefined) orphanPouredRemoved = orphanIds.length;
    }
  }
  return { method: `${apiName}.delete`, orphanPouredRemoved };
}

function summarizePoured(result: unknown, method: string, includesPlanes = false): RebuildSummary {
  const poured = toArray(result).map((item) => ({
    pourPrimitiveId: stringOrUndefined(readState(item, "getState_PourPrimitiveId")),
    layer: readState(item, "getState_Layer"),
    fillCount: toArray(readState(item, "getState_PourFills")).length
  }));
  return {
    method,
    pouredCount: poured.length,
    poured,
    planePouredCount: poured.filter((item) => !item.pourPrimitiveId).length,
    includesPlanes
  };
}

/**
 * Refills pours through the native API. `rebuildCopperRegionsByLayer` and `rebuildAllCopperRegions` also refill
 * inner plane copper (plane zones); `rebuildCopperRegions` only refills pours.
 * Returns `null` when the native rebuild API is missing, so callers can fall back.
 */
export async function rebuildNativeCopper(
  eda: EasyEdaApi,
  target: { zoneId?: string; layer?: number | number[]; pour?: unknown } = {}
): Promise<RebuildSummary | null> {
  const pourApi = eda.pcb_PrimitivePour;
  if (!pourApi) return null;

  if (target.zoneId) {
    if (pourApi.rebuildCopperRegions) {
      return summarizePoured(
        await pourApi.rebuildCopperRegions([target.zoneId]),
        "pcb_PrimitivePour.rebuildCopperRegions"
      );
    }
    const pour = target.pour ?? (pourApi.get ? await pourApi.get(target.zoneId) : undefined);
    if (pour && typeof (pour as Record<string, unknown>).rebuildCopperRegion === "function") {
      const result = await (pour as { rebuildCopperRegion: () => Promise<unknown> }).rebuildCopperRegion();
      return summarizePoured(result, "IPCB_PrimitivePour.rebuildCopperRegion");
    }
    return null;
  }

  if (target.layer !== undefined && pourApi.rebuildCopperRegionsByLayer) {
    return summarizePoured(
      await pourApi.rebuildCopperRegionsByLayer(target.layer),
      "pcb_PrimitivePour.rebuildCopperRegionsByLayer",
      true
    );
  }
  if (pourApi.rebuildAllCopperRegions) {
    return summarizePoured(await pourApi.rebuildAllCopperRegions(), "pcb_PrimitivePour.rebuildAllCopperRegions", true);
  }
  if (pourApi.rebuildCopperRegions) {
    return summarizePoured(await pourApi.rebuildCopperRegions(), "pcb_PrimitivePour.rebuildCopperRegions");
  }
  return null;
}

/** Refills one pour after create/modify without failing the mutation when the refill fails. */
export async function tryRebuildPour(
  eda: EasyEdaApi,
  zoneId: string,
  pour?: unknown
): Promise<{ attempted: boolean; ok: boolean; method?: string; pouredCount?: number; error?: string }> {
  try {
    const summary = await rebuildNativeCopper(eda, { zoneId, pour });
    if (!summary) {
      return { attempted: false, ok: false, error: "No pour rebuild API available; run action='rebuild'." };
    }
    return { attempted: true, ok: true, method: summary.method, pouredCount: summary.pouredCount };
  } catch (error) {
    return {
      attempted: true,
      ok: false,
      error: `${error instanceof Error ? error.message : String(error)} (the zone itself was saved; run action='rebuild', optionally with its layer, to refill).`
    };
  }
}
