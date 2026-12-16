import {
  apiError,
  ensureApi,
  isRecord,
  numeric,
  optionalCall,
  pickString,
  sanitize,
  stringOrUndefined,
  toArray
} from "../helpers.js";
import { assertDocumentTargetMatch, extractDocumentIdentity } from "../identity.js";
import { extensionMutations } from "./mutationManager.js";
import { isCopperLayerId, planeRefillAdvice, resolveCopperLayer, trimTrailingUndefined } from "./pcbCopperPour.js";
import type { EasyEdaApi } from "../types.js";

/**
 * Tracks and vias use the official EasyEDA Pro API (`@jlceda/pro-api-types@0.4.33`):
 * - `eda.pcb_PrimitiveLine.create(net, layer, startX, startY, endX, endY, lineWidth?, primitiveLock?)`
 * - `eda.pcb_PrimitiveVia.create(net, x, y, holeDiameter, diameter, viaType?, designRuleBlindViaName?, solderMaskExpansion?, primitiveLock?)`
 *
 * - `eda.pcb_PrimitiveArc.getAll / modify(id, { net, layer, startX, startY, endX, endY, arcAngle, lineWidth }) /
 *   delete(ids)`: arc-shaped tracks are a separate primitive. They are listed as tracks with `shape: "arc"` (copper
 *   layers only; arcs on silkscreen or the outline are not tracks), and modify/delete go to `pcb_PrimitiveArc`.
 *
 * All coordinates and sizes are native PCB canvas units (mil), Cartesian with Y up, passed through unchanged.
 * `pcb_PrimitiveTrack` is not part of the official API; it stays only as a feature-detected legacy fallback.
 */
export const DEFAULT_TRACK_WIDTH_MIL = 10; // 0.254 mm
export const DEFAULT_VIA_DIAMETER_MIL = 24; // about 0.6 mm
export const DEFAULT_VIA_HOLE_MIL = 12; // about 0.3 mm
/**
 * Why a confirmed track change can leave the board unchanged. In EasyEDA Pro 4.1.126 the API forwards a write only to
 * the active PCB tab (else it returns null), and its window bridge swallows canvas errors such as an unknown id, so
 * `pcb_PrimitiveLine.delete` still returns true.
 */
export const NOT_APPLIED_HINT =
  "EasyEDA changes nothing when the PCB is not the active tab in EasyEDA (another document, the 3D view or a dialog in front), " +
  "when the document is read-only, or when the id is no longer on the board (deleted or re-created by EasyEDA, e.g. after a merge). " +
  "Make the PCB tab active, list the tracks again for the current id, and prepare the change again.";

/** A via read back without a returned id must sit this close (mil) to the requested centre. */
const VIA_POSITION_TOLERANCE_MIL = 1;
export const TRACK_VIA_UNIT_NOTE =
  "Coordinates and sizes are native PCB units (mil), Y up, passed through unchanged (1 mm = 39.37 mil).";

function milHint(label: string, value: number, threshold: number): string | undefined {
  if (value >= threshold) return undefined;
  return `${label} ${value} is below ${threshold} mil. The bridge uses mil, not mm: ${value} mm would be ${Number((value / 0.0254).toFixed(2))} mil.`;
}

/** Maps a via type name or number onto `EPCB_PrimitiveViaType` (0 through, 1 blind/buried, 2 stitching). */
export function resolveViaType(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (raw === 0 || raw === 1 || raw === 2) return raw;
  const key = String(raw)
    .trim()
    .toLowerCase()
    .replace(/[\s_-]/g, "");
  if (["0", "via", "through", "throughhole", "normal"].includes(key)) return 0;
  if (["1", "blind", "buried", "blindburied"].includes(key)) return 1;
  if (["2", "stitching", "stitch", "suture"].includes(key)) return 2;
  throw apiError(
    "invalid_parameters",
    `Unknown viaType '${String(raw)}'. Use 'through', 'blind' or 'stitching' (0, 1, 2).`
  );
}

const TRACK_CREATE_OPTION_KEYS = ["primitiveLock", "locked"];
const VIA_CREATE_OPTION_KEYS = ["viaType", "designRuleBlindViaName", "primitiveLock", "locked"];

function createOptions(properties: unknown, allowed: string[], entity: string): Record<string, unknown> {
  if (properties === undefined || properties === null) return {};
  if (!isRecord(properties)) throw apiError("invalid_parameters", "'properties' must be an object.");
  const unknownKeys = Object.keys(properties).filter((key) => !allowed.includes(key));
  if (unknownKeys.length > 0) {
    throw apiError(
      "invalid_parameters",
      `Unsupported ${entity} create option(s): ${unknownKeys.join(", ")}. Supported in 'properties': ${allowed.join(", ")}.`
    );
  }
  const lock = properties.primitiveLock ?? properties.locked;
  if (lock !== undefined && typeof lock !== "boolean") {
    throw apiError("invalid_parameters", "'primitiveLock' must be a boolean.");
  }
  return { ...properties, ...(lock !== undefined ? { primitiveLock: lock } : {}) };
}

export interface NormalizedPcbTrack {
  primitiveId: string;
  net?: string;
  layer: string | number;
  lineWidth: number;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  /** Mil. For an arc, the length along the arc. */
  length: number;
  locked?: boolean;
  /** Only on arc tracks (`pcb_PrimitiveArc`); straight tracks (`pcb_PrimitiveLine`) leave it out. */
  shape?: "arc";
  /** Arc angle in degrees from start to end (negative is clockwise), `0 < |arcAngle| < 360`. Arcs only. */
  arcAngle?: number;
  /** Mil. Arcs only. */
  radius?: number;
  raw?: Record<string, unknown>;
}

/** Track kind behind an id: `pcb_PrimitiveLine` ("line") or `pcb_PrimitiveArc` ("arc"). */
export type TrackShape = "line" | "arc";

export interface NormalizedPcbVia {
  primitiveId: string;
  net?: string;
  x: number;
  y: number;
  diameter: number;
  holeDiameter: number;
  startLayer?: string | number;
  endLayer?: string | number;
  viaType?: number;
  locked?: boolean;
  raw?: Record<string, unknown>;
}

export type PcbTrackViaOperation =
  | {
      entity: "track";
      action: "create";
      net: string;
      layer: string | number;
      startX: number;
      startY: number;
      endX: number;
      endY: number;
      lineWidth?: number;
      primitiveLock?: boolean;
    }
  | {
      entity: "track";
      action: "modify";
      trackId: string;
      /** Absent in operations from extensions before 0.5.10: a straight line. */
      shape?: TrackShape;
      properties: {
        net?: string;
        layer?: string | number;
        lineWidth?: number;
        startX?: number;
        startY?: number;
        endX?: number;
        endY?: number;
        /** Arcs only. */
        arcAngle?: number;
      };
    }
  | {
      entity: "track";
      action: "delete";
      trackId: string;
      /** Absent in operations from extensions before 0.5.10: a straight line. */
      shape?: TrackShape;
    }
  | {
      entity: "via";
      action: "create";
      net: string;
      x: number;
      y: number;
      diameter?: number;
      holeDiameter?: number;
      startLayer?: string | number;
      endLayer?: string | number;
      viaType?: number;
      designRuleBlindViaName?: string | null;
      primitiveLock?: boolean;
    }
  | {
      entity: "via";
      action: "modify";
      viaId: string;
      properties: {
        net?: string;
        x?: number;
        y?: number;
        diameter?: number;
        holeDiameter?: number;
        startLayer?: string | number;
        endLayer?: string | number;
      };
    }
  | {
      entity: "via";
      action: "delete";
      viaId: string;
    };

function getProp(obj: any, getterName: string, propNames: string[]): any {
  if (!obj || typeof obj !== "object") return undefined;
  if (typeof obj[getterName] === "function") {
    try {
      const val = obj[getterName]();
      if (val !== undefined && val !== null) return val;
    } catch {
      // ignore
    }
  }
  for (const prop of propNames) {
    if (obj[prop] !== undefined && obj[prop] !== null) {
      return obj[prop];
    }
  }
  return undefined;
}

export function normalizePcbTrack(raw: unknown, includeRaw = false): NormalizedPcbTrack | null {
  if (!raw || typeof raw !== "object") return null;

  const primitiveId = String(getProp(raw, "getState_PrimitiveId", ["primitiveId", "id", "uuid"]) ?? "");
  if (!primitiveId) return null;

  const net = stringOrUndefined(getProp(raw, "getState_Net", ["net", "netName"]));
  const layer = getProp(raw, "getState_Layer", ["layer", "layerId"]) ?? 1;
  const lineWidth = numeric(getProp(raw, "getState_LineWidth", ["lineWidth", "width"])) ?? 0.254;
  const startX = numeric(getProp(raw, "getState_StartX", ["startX", "x1"])) ?? 0;
  const startY = numeric(getProp(raw, "getState_StartY", ["startY", "y1"])) ?? 0;
  const endX = numeric(getProp(raw, "getState_EndX", ["endX", "x2"])) ?? 0;
  const endY = numeric(getProp(raw, "getState_EndY", ["endY", "y2"])) ?? 0;
  const locked = Boolean(getProp(raw, "getState_PrimitiveLock", ["locked", "primitiveLock"]));

  const dx = endX - startX;
  const dy = endY - startY;
  const length = Number(Math.sqrt(dx * dx + dy * dy).toFixed(4));

  return {
    primitiveId,
    net,
    layer,
    lineWidth,
    startX,
    startY,
    endX,
    endY,
    length,
    locked,
    ...(includeRaw ? { raw: sanitize(raw) as Record<string, unknown> } : {})
  };
}

/** Radius and length (mil) of an arc from its chord and its angle in degrees. */
export function arcGeometry(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  arcAngle: number
): { radius: number; length: number } {
  const chord = Math.hypot(endX - startX, endY - startY);
  const theta = (Math.abs(arcAngle) * Math.PI) / 180;
  const halfSin = Math.sin(theta / 2);
  if (!(theta > 1e-9) || Math.abs(halfSin) < 1e-12) {
    return { radius: 0, length: Number(chord.toFixed(4)) };
  }
  const radius = chord / (2 * Math.abs(halfSin));
  return { radius: Number(radius.toFixed(4)), length: Number((radius * theta).toFixed(4)) };
}

/** Normalizes an `IPCB_PrimitiveArc` into a track with `shape: "arc"`, `arcAngle`, `radius` and the arc length. */
export function normalizePcbArcTrack(raw: unknown, includeRaw = false): NormalizedPcbTrack | null {
  const track = normalizePcbTrack(raw, includeRaw);
  if (!track) return null;
  const arcAngle = numeric(getProp(raw, "getState_ArcAngle", ["arcAngle", "angle"])) ?? 0;
  const { radius, length } = arcGeometry(track.startX, track.startY, track.endX, track.endY, arcAngle);
  const { raw: rawRecord, ...rest } = track;
  return {
    ...rest,
    length,
    shape: "arc",
    arcAngle,
    radius,
    ...(rawRecord ? { raw: rawRecord } : {})
  };
}

export function normalizePcbVia(raw: unknown, includeRaw = false): NormalizedPcbVia | null {
  if (!raw || typeof raw !== "object") return null;

  const primitiveId = String(getProp(raw, "getState_PrimitiveId", ["primitiveId", "id", "uuid"]) ?? "");
  if (!primitiveId) return null;

  const net = stringOrUndefined(getProp(raw, "getState_Net", ["net", "netName"]));
  const x = numeric(getProp(raw, "getState_X", ["x", "centerX"])) ?? 0;
  const y = numeric(getProp(raw, "getState_Y", ["y", "centerY"])) ?? 0;
  const diameter = numeric(getProp(raw, "getState_Diameter", ["diameter", "size", "outerDiameter"])) ?? 0.6;
  const holeDiameter = numeric(getProp(raw, "getState_HoleDiameter", ["holeDiameter", "hole", "drill"])) ?? 0.3;
  const startLayer = getProp(raw, "getState_StartLayer", ["startLayer", "fromLayer"]);
  const endLayer = getProp(raw, "getState_EndLayer", ["endLayer", "toLayer"]);
  const viaType = numeric(getProp(raw, "getState_ViaType", ["viaType"]));
  const locked = Boolean(getProp(raw, "getState_PrimitiveLock", ["locked", "primitiveLock"]));

  return {
    primitiveId,
    net,
    x,
    y,
    diameter,
    holeDiameter,
    startLayer,
    endLayer,
    ...(viaType !== undefined ? { viaType } : {}),
    locked,
    ...(includeRaw ? { raw: sanitize(raw) as Record<string, unknown> } : {})
  };
}

export async function fetchPcbTracks(
  eda: EasyEdaApi,
  filters: {
    net?: string;
    layer?: string | number;
    primitiveId?: string;
    limit?: number;
    includeRaw?: boolean;
    /** Also list arc tracks (`pcb_PrimitiveArc` on copper layers). Default true. */
    includeArcs?: boolean;
    /** Skip this many matching tracks (paging). Default 0. */
    offset?: number;
    /** Internal callers that need every track: no limit and no 500 cap. */
    all?: boolean;
  } = {}
): Promise<{ total: number; count: number; offset: number; nextOffset: number | null; tracks: NormalizedPcbTrack[] }> {
  let rawList: unknown[] = [];
  if (eda.pcb_PrimitiveTrack?.getAll) {
    rawList = toArray(await eda.pcb_PrimitiveTrack.getAll());
  } else if (eda.pcb_PrimitiveLine?.getAll) {
    rawList = toArray(await eda.pcb_PrimitiveLine.getAll());
  }

  let tracks = rawList
    .map((item) => normalizePcbTrack(item, filters.includeRaw))
    .filter((t): t is NormalizedPcbTrack => t !== null);

  if (filters.includeArcs !== false && eda.pcb_PrimitiveArc?.getAll) {
    // Arcs are also used on silkscreen, the board outline and other line layers; only copper arcs are tracks.
    const arcs = toArray(await optionalCall(() => eda.pcb_PrimitiveArc.getAll()));
    for (const item of arcs) {
      const arc = normalizePcbArcTrack(item, filters.includeRaw);
      if (arc && isCopperLayerId(numeric(arc.layer))) tracks.push(arc);
    }
  }

  const total = tracks.length;

  if (filters.primitiveId) {
    const id = filters.primitiveId.toLowerCase();
    tracks = tracks.filter((t) => t.primitiveId.toLowerCase() === id);
  }
  if (filters.net) {
    const net = filters.net.toLowerCase();
    tracks = tracks.filter((t) => t.net?.toLowerCase() === net);
  }
  if (filters.layer !== undefined) {
    const layerStr = String(filters.layer).toLowerCase();
    tracks = tracks.filter((t) => String(t.layer).toLowerCase() === layerStr);
  }

  const count = tracks.length;
  const { offset, end, nextOffset } = pageWindow(count, filters);
  return { total, count, offset, nextOffset, tracks: tracks.slice(offset, end) };
}

/** Max items one list call returns. */
export const MAX_LIST_LIMIT = 500;

/** The slice of `count` matches one page covers: default limit 100, at most 500, `all` takes everything. */
export function pageWindow(
  count: number,
  filters: { limit?: number; offset?: number; all?: boolean }
): { offset: number; end: number; nextOffset: number | null } {
  const offset = Math.max(0, Math.floor(numeric(filters.offset) ?? 0));
  if (filters.all) return { offset: 0, end: count, nextOffset: null };
  const limit = filters.limit && filters.limit > 0 ? Math.min(filters.limit, MAX_LIST_LIMIT) : 100;
  const end = Math.min(count, offset + limit);
  return { offset, end, nextOffset: end < count ? end : null };
}

export async function fetchPcbVias(
  eda: EasyEdaApi,
  filters: {
    net?: string;
    primitiveId?: string;
    limit?: number;
    includeRaw?: boolean;
    /** Skip this many matching vias (paging). Default 0. */
    offset?: number;
    /** Internal callers that need every via: no limit and no 500 cap. */
    all?: boolean;
  } = {}
): Promise<{ total: number; count: number; offset: number; nextOffset: number | null; vias: NormalizedPcbVia[] }> {
  let rawList: unknown[] = [];
  if (eda.pcb_PrimitiveVia?.getAll) {
    rawList = toArray(await eda.pcb_PrimitiveVia.getAll());
  }

  let vias = rawList
    .map((item) => normalizePcbVia(item, filters.includeRaw))
    .filter((v): v is NormalizedPcbVia => v !== null);

  const total = vias.length;

  if (filters.primitiveId) {
    const id = filters.primitiveId.toLowerCase();
    vias = vias.filter((v) => v.primitiveId.toLowerCase() === id);
  }
  if (filters.net) {
    const net = filters.net.toLowerCase();
    vias = vias.filter((v) => v.net?.toLowerCase() === net);
  }

  const count = vias.length;
  const { offset, end, nextOffset } = pageWindow(count, filters);
  return { total, count, offset, nextOffset, vias: vias.slice(offset, end) };
}

export async function preparePcbTrackViaMutation(
  api: () => EasyEdaApi,
  params: Record<string, any>
): Promise<Record<string, unknown>> {
  const eda = api();
  const documentInfo = await optionalCall(() => eda.dmt_SelectControl?.getCurrentDocumentInfo?.());
  const currentTarget = extractDocumentIdentity(documentInfo, undefined, "native_api");

  const expectedTarget = params.expectedTarget ?? params.target;
  if (expectedTarget) {
    assertDocumentTargetMatch(expectedTarget, currentTarget);
  }

  if (currentTarget.documentType && currentTarget.documentType !== "pcb" && currentTarget.documentType !== "unknown") {
    throw apiError("wrong_document", "PCB track and via mutations require an active PCB document.");
  }

  const entity = String(params.entity ?? "").toLowerCase();
  const action = String(params.action ?? "").toLowerCase();

  if (!["track", "via"].includes(entity)) {
    throw apiError("invalid_parameters", "Parameter 'entity' must be 'track' or 'via'.");
  }
  if (!["create", "modify", "delete"].includes(action)) {
    throw apiError("invalid_parameters", "Parameter 'action' must be 'create', 'modify', or 'delete'.");
  }

  if (entity === "track") {
    if (action === "create") {
      const net = stringOrUndefined(params.net);
      if (!net) {
        throw apiError("missing_parameters", "Track creation requires 'net'.");
      }
      const layer = resolveCopperLayer(params.layer, 1);
      const startX = numeric(params.startX);
      const startY = numeric(params.startY);
      const endX = numeric(params.endX);
      const endY = numeric(params.endY);
      if (startX === undefined || startY === undefined || endX === undefined || endY === undefined) {
        throw apiError("missing_parameters", "Track creation requires 'startX', 'startY', 'endX', and 'endY'.");
      }
      const lineWidth = numeric(params.lineWidth) ?? DEFAULT_TRACK_WIDTH_MIL;
      if (lineWidth <= 0) {
        throw apiError("invalid_parameters", "Track 'lineWidth' must be greater than 0 (mil).");
      }
      const options = createOptions(params.properties, TRACK_CREATE_OPTION_KEYS, "track");
      const warnings = [milHint("lineWidth", lineWidth, 2)].filter((w): w is string => Boolean(w));

      const impact =
        `Creates PCB track on layer ${layer} (Net: ${net}, width: ${lineWidth} mil) from (${startX}, ${startY}) to (${endX}, ${endY}) mil.` +
        (warnings.length > 0 ? ` Warning: ${warnings.join(" ")}` : "");
      const operation: PcbTrackViaOperation = {
        entity: "track",
        action: "create",
        net,
        layer,
        startX,
        startY,
        endX,
        endY,
        lineWidth,
        ...(typeof options.primitiveLock === "boolean" ? { primitiveLock: options.primitiveLock } : {})
      };

      const record = extensionMutations.prepare({
        domain: "pcb",
        action: "createTrack",
        target: currentTarget,
        operation,
        before: { exists: false },
        requestedAfter: { net, layer, startX, startY, endX, endY, lineWidth },
        changedKeys: ["net", "layer", "startX", "startY", "endX", "endY", "lineWidth"],
        scope: `track:create:layer=${layer}:net=${net}`,
        impact,
        ttlMs: 5 * 60_000
      });

      return {
        mutationId: record.mutationId,
        confirmation: record.confirmation,
        action: "createTrack",
        target: record.target,
        preview: record.preview,
        expiresAt: record.expiresAt,
        unitNote: TRACK_VIA_UNIT_NOTE,
        ...(warnings.length > 0 ? { warnings } : {})
      };
    }

    if (action === "modify") {
      const trackId = pickString(params, ["trackId", "primitiveId", "id"]);
      if (!trackId) {
        throw apiError("missing_parameters", "Track modification requires 'trackId'.");
      }
      const properties = isRecord(params.properties) ? { ...(params.properties as Record<string, any>) } : {};
      const changedKeys = Object.keys(properties);
      if (changedKeys.length === 0) {
        throw apiError("missing_parameters", "Track modification requires non-empty 'properties' object.");
      }
      if (properties.layer !== undefined) properties.layer = resolveCopperLayer(properties.layer);

      const { tracks } = await fetchPcbTracks(eda, { primitiveId: trackId, limit: 1 });
      const currentTrack = tracks[0];
      if (!currentTrack) {
        throw apiError("not_found", `Track with primitiveId '${trackId}' not found on active PCB.`);
      }
      const shape: TrackShape = currentTrack.shape === "arc" ? "arc" : "line";
      if (properties.arcAngle !== undefined) {
        const angle = numeric(properties.arcAngle);
        if (shape !== "arc") {
          throw apiError(
            "invalid_parameters",
            `Track '${trackId}' is a straight track; only arc tracks have 'arcAngle'.`
          );
        }
        if (angle === undefined || !(Math.abs(angle) > 0 && Math.abs(angle) < 360)) {
          throw apiError(
            "invalid_parameters",
            "'arcAngle' must be a number of degrees with 0 < |arcAngle| < 360 (negative is clockwise)."
          );
        }
        properties.arcAngle = angle;
      }

      const impact = `Modifies PCB ${shape === "arc" ? "arc track" : "track"} ${trackId} (Net: ${currentTrack.net ?? "none"}, Layer: ${currentTrack.layer}) changing fields: ${changedKeys.join(", ")}.`;
      const operation: PcbTrackViaOperation = {
        entity: "track",
        action: "modify",
        trackId,
        shape,
        properties
      };

      const record = extensionMutations.prepare({
        domain: "pcb",
        action: "modifyTrack",
        target: currentTarget,
        operation,
        before: currentTrack,
        requestedAfter: { ...currentTrack, ...properties },
        changedKeys,
        scope: `track:modify:${trackId}`,
        impact,
        ttlMs: 5 * 60_000
      });

      return {
        mutationId: record.mutationId,
        confirmation: record.confirmation,
        action: "modifyTrack",
        target: record.target,
        preview: record.preview,
        expiresAt: record.expiresAt
      };
    }

    if (action === "delete") {
      const trackId = pickString(params, ["trackId", "primitiveId", "id"]);
      if (!trackId) {
        throw apiError("missing_parameters", "Track deletion requires 'trackId'.");
      }

      const { tracks } = await fetchPcbTracks(eda, { primitiveId: trackId, limit: 1 });
      const currentTrack = tracks[0];
      if (!currentTrack) {
        throw apiError("not_found", `Track with primitiveId '${trackId}' not found on active PCB.`);
      }

      const shape: TrackShape = currentTrack.shape === "arc" ? "arc" : "line";
      const impact = `Destructively deletes PCB ${shape === "arc" ? `arc track (${currentTrack.arcAngle}°)` : "track"} ${trackId} (Net: ${currentTrack.net ?? "none"}, Layer: ${currentTrack.layer}, length: ${currentTrack.length} mil).`;
      const operation: PcbTrackViaOperation = {
        entity: "track",
        action: "delete",
        trackId,
        shape
      };

      const record = extensionMutations.prepare({
        domain: "pcb",
        action: "deleteTrack",
        target: currentTarget,
        operation,
        before: currentTrack,
        requestedAfter: { exists: false },
        changedKeys: ["deleted"],
        scope: `track:delete:${trackId}`,
        impact,
        ttlMs: 5 * 60_000
      });

      return {
        mutationId: record.mutationId,
        confirmation: record.confirmation,
        action: "deleteTrack",
        target: record.target,
        preview: record.preview,
        expiresAt: record.expiresAt
      };
    }
  }

  if (entity === "via") {
    if (action === "create") {
      const net = stringOrUndefined(params.net);
      if (!net) {
        throw apiError("missing_parameters", "Via creation requires 'net'.");
      }
      const x = numeric(params.x);
      const y = numeric(params.y);
      if (x === undefined || y === undefined) {
        throw apiError("missing_parameters", "Via creation requires 'x' and 'y'.");
      }
      const diameter = numeric(params.diameter) ?? DEFAULT_VIA_DIAMETER_MIL;
      const holeDiameter = numeric(params.holeDiameter) ?? DEFAULT_VIA_HOLE_MIL;
      if (holeDiameter <= 0 || diameter <= holeDiameter) {
        throw apiError(
          "invalid_parameters",
          `Via needs 0 < holeDiameter < diameter (got hole ${holeDiameter}, diameter ${diameter} mil).`
        );
      }
      const options = createOptions(params.properties, VIA_CREATE_OPTION_KEYS, "via");
      const viaType = resolveViaType(options.viaType);
      const designRuleBlindViaName =
        options.designRuleBlindViaName === undefined ? undefined : (options.designRuleBlindViaName as string | null);
      if (
        designRuleBlindViaName !== undefined &&
        designRuleBlindViaName !== null &&
        typeof designRuleBlindViaName !== "string"
      ) {
        throw apiError("invalid_parameters", "'designRuleBlindViaName' must be a string or null.");
      }
      const warnings = [milHint("diameter", diameter, 4), milHint("holeDiameter", holeDiameter, 2)].filter(
        (w): w is string => Boolean(w)
      );
      if (params.startLayer !== undefined || params.endLayer !== undefined) {
        warnings.push(
          "startLayer/endLayer are not part of the EasyEDA Pro via API and were ignored; a blind/buried via needs properties.viaType 'blind' and properties.designRuleBlindViaName."
        );
      }

      const impact =
        `Creates PCB via at (${x}, ${y}) mil (Net: ${net}, outer: ${diameter} mil, drill: ${holeDiameter} mil` +
        `${viaType !== undefined ? `, type: ${["through", "blind", "stitching"][viaType]}` : ""}).` +
        (warnings.length > 0 ? ` Warning: ${warnings.join(" ")}` : "");
      const operation: PcbTrackViaOperation = {
        entity: "via",
        action: "create",
        net,
        x,
        y,
        diameter,
        holeDiameter,
        ...(viaType !== undefined ? { viaType } : {}),
        ...(designRuleBlindViaName !== undefined ? { designRuleBlindViaName } : {}),
        ...(typeof options.primitiveLock === "boolean" ? { primitiveLock: options.primitiveLock } : {})
      };

      const record = extensionMutations.prepare({
        domain: "pcb",
        action: "createVia",
        target: currentTarget,
        operation,
        before: { exists: false },
        requestedAfter: { net, x, y, diameter, holeDiameter, viaType, designRuleBlindViaName },
        changedKeys: ["net", "x", "y", "diameter", "holeDiameter"],
        scope: `via:create:net=${net}:at=(${x},${y})`,
        impact,
        ttlMs: 5 * 60_000
      });

      return {
        mutationId: record.mutationId,
        confirmation: record.confirmation,
        action: "createVia",
        target: record.target,
        preview: record.preview,
        expiresAt: record.expiresAt,
        unitNote: TRACK_VIA_UNIT_NOTE,
        ...(warnings.length > 0 ? { warnings } : {})
      };
    }

    if (action === "modify") {
      const viaId = pickString(params, ["viaId", "primitiveId", "id"]);
      if (!viaId) {
        throw apiError("missing_parameters", "Via modification requires 'viaId'.");
      }
      const properties = isRecord(params.properties) ? (params.properties as Record<string, any>) : {};
      const changedKeys = Object.keys(properties);
      if (changedKeys.length === 0) {
        throw apiError("missing_parameters", "Via modification requires non-empty 'properties' object.");
      }

      const { vias } = await fetchPcbVias(eda, { primitiveId: viaId, limit: 1 });
      const currentVia = vias[0];
      if (!currentVia) {
        throw apiError("not_found", `Via with primitiveId '${viaId}' not found on active PCB.`);
      }

      const impact = `Modifies PCB via ${viaId} (Net: ${currentVia.net ?? "none"}, at (${currentVia.x}, ${currentVia.y})) changing fields: ${changedKeys.join(", ")}.`;
      const operation: PcbTrackViaOperation = {
        entity: "via",
        action: "modify",
        viaId,
        properties
      };

      const record = extensionMutations.prepare({
        domain: "pcb",
        action: "modifyVia",
        target: currentTarget,
        operation,
        before: currentVia,
        requestedAfter: { ...currentVia, ...properties },
        changedKeys,
        scope: `via:modify:${viaId}`,
        impact,
        ttlMs: 5 * 60_000
      });

      return {
        mutationId: record.mutationId,
        confirmation: record.confirmation,
        action: "modifyVia",
        target: record.target,
        preview: record.preview,
        expiresAt: record.expiresAt
      };
    }

    if (action === "delete") {
      const viaId = pickString(params, ["viaId", "primitiveId", "id"]);
      if (!viaId) {
        throw apiError("missing_parameters", "Via deletion requires 'viaId'.");
      }

      const { vias } = await fetchPcbVias(eda, { primitiveId: viaId, limit: 1 });
      const currentVia = vias[0];
      if (!currentVia) {
        throw apiError("not_found", `Via with primitiveId '${viaId}' not found on active PCB.`);
      }

      const impact = `Destructively deletes PCB via ${viaId} at (${currentVia.x}, ${currentVia.y}) (Net: ${currentVia.net ?? "none"}).`;
      const operation: PcbTrackViaOperation = {
        entity: "via",
        action: "delete",
        viaId
      };

      const record = extensionMutations.prepare({
        domain: "pcb",
        action: "deleteVia",
        target: currentTarget,
        operation,
        before: currentVia,
        requestedAfter: { exists: false },
        changedKeys: ["deleted"],
        scope: `via:delete:${viaId}`,
        impact,
        ttlMs: 5 * 60_000
      });

      return {
        mutationId: record.mutationId,
        confirmation: record.confirmation,
        action: "deleteVia",
        target: record.target,
        preview: record.preview,
        expiresAt: record.expiresAt
      };
    }
  }

  throw apiError("invalid_parameters", `Unsupported track/via mutation operation '${entity}:${action}'.`);
}

/** Distance tolerance (mil) when matching a created track against merged or split copper. */
const TRACK_MATCH_TOLERANCE_MIL = 1;

/**
 * Same-net, same-layer tracks that lie on the line of `segment` and together cover it from start to end, sorted
 * along the segment. `undefined` when they do not cover it. Coordinates in mil.
 */
export function findTracksCoveringSegment(
  tracks: NormalizedPcbTrack[],
  segment: { net?: string; layer: number | string; startX: number; startY: number; endX: number; endY: number }
): NormalizedPcbTrack[] | undefined {
  const tolerance = TRACK_MATCH_TOLERANCE_MIL;
  const dx = segment.endX - segment.startX;
  const dy = segment.endY - segment.startY;
  const length = Math.hypot(dx, dy);
  const net = (segment.net ?? "").toLowerCase();
  const offLine = (x: number, y: number): number =>
    length === 0
      ? Math.hypot(x - segment.startX, y - segment.startY)
      : Math.abs((x - segment.startX) * dy - (y - segment.startY) * dx) / length;
  const along = (x: number, y: number): number =>
    length === 0 ? 0 : ((x - segment.startX) * dx + (y - segment.startY) * dy) / length;

  const spans: Array<{ track: NormalizedPcbTrack; from: number; to: number }> = [];
  for (const track of tracks) {
    if (track.shape === "arc") continue; // a straight segment is never covered by arcs
    if (String(track.layer) !== String(segment.layer)) continue;
    if ((track.net ?? "").toLowerCase() !== net) continue;
    if (offLine(track.startX, track.startY) > tolerance || offLine(track.endX, track.endY) > tolerance) continue;
    const a = along(track.startX, track.startY);
    const b = along(track.endX, track.endY);
    const from = Math.max(Math.min(a, b), 0);
    const to = Math.min(Math.max(a, b), length);
    if (length > tolerance && to - from <= tolerance) continue; // touches the segment line outside it
    spans.push({ track, from, to });
  }
  if (!spans.length) return undefined;
  spans.sort((p, q) => p.from - q.from);
  let reach = 0;
  for (const span of spans) {
    if (span.from > reach + tolerance) return undefined;
    reach = Math.max(reach, span.to);
  }
  return reach >= length - tolerance ? spans.map((span) => span.track) : undefined;
}

/** Plane-refill warning for a via change; never fails the mutation. */
async function viaPlaneAdvice(eda: EasyEdaApi): Promise<Record<string, unknown>> {
  const advice = await optionalCall(() => planeRefillAdvice(eda));
  return advice ? { planeLayers: advice.planeLayers, warnings: [advice.warning] } : {};
}

export async function executePcbTrackViaMutation(
  api: () => EasyEdaApi,
  op: PcbTrackViaOperation,
  before?: unknown
): Promise<{ executed: boolean; readback: Record<string, unknown> }> {
  const eda = api();

  if (op.entity === "track") {
    if (op.action === "create") {
      let res: unknown;
      let method: string;
      const layer = typeof op.layer === "number" ? op.layer : resolveCopperLayer(op.layer);
      const lineWidth = op.lineWidth ?? DEFAULT_TRACK_WIDTH_MIL;

      if (eda.pcb_PrimitiveLine?.create) {
        // Official signature: create(net, layer, startX, startY, endX, endY, lineWidth?, primitiveLock?)
        res = await eda.pcb_PrimitiveLine.create(
          ...trimTrailingUndefined([op.net, layer, op.startX, op.startY, op.endX, op.endY, lineWidth, op.primitiveLock])
        );
        method = "pcb_PrimitiveLine.create";
      } else if (eda.pcb_PrimitiveTrack?.create) {
        // Legacy fallback: pcb_PrimitiveTrack is not part of the official API.
        res = await eda.pcb_PrimitiveTrack.create({
          net: op.net,
          layer,
          startX: op.startX,
          startY: op.startY,
          endX: op.endX,
          endY: op.endY,
          lineWidth
        });
        method = "pcb_PrimitiveTrack.create";
      } else {
        ensureApi("pcb_PrimitiveLine", "create", eda);
        method = "none";
      }
      if (res === undefined || res === null || res === false) {
        throw apiError("create_failed", `${method} returned no primitive; EasyEDA did not create the track.`);
      }
      const createdId = stringOrUndefined(
        getProp(res, "getState_PrimitiveId", ["primitiveId", "id", "uuid"]) ??
          (typeof res === "string" ? res : undefined)
      );

      // Readback verification
      const matchedTrack = createdId
        ? (await fetchPcbTracks(eda, { primitiveId: createdId, limit: 1 })).tracks.find(
            (t) => t.primitiveId === createdId
          )
        : undefined;
      if (matchedTrack) {
        return {
          executed: true,
          readback: {
            action: "createTrack",
            primitiveId: matchedTrack.primitiveId,
            method,
            track: matchedTrack
          }
        };
      }

      // EasyEDA merges a new line into collinear same-net copper, or splits a track where the new line ends on it;
      // the created id is then gone, but the copper is there under other ids.
      const segment = { net: op.net, layer, startX: op.startX, startY: op.startY, endX: op.endX, endY: op.endY };
      const { tracks: sameNetTracks } = await fetchPcbTracks(eda, { net: op.net, layer, all: true });
      const covering = findTracksCoveringSegment(sameNetTracks, segment);
      if (!covering) {
        throw apiError(
          "readback_failed",
          `Created PCB track${createdId ? ` '${createdId}'` : ""} could not be verified on readback: no track on layer ${layer}` +
            ` (net ${op.net || "none"}) covers (${op.startX}, ${op.startY}) to (${op.endX}, ${op.endY}).`
        );
      }
      const coveringIds = covering.map((t) => t.primitiveId);
      return {
        executed: true,
        readback: {
          action: "createTrack",
          primitiveId: coveringIds[0],
          primitiveIds: coveringIds,
          ...(createdId ? { createdId } : {}),
          mergedOrSplit: true,
          method,
          track: covering[0],
          tracks: covering,
          warnings: [
            `EasyEDA merged or split the new track with existing ${op.net || "unnamed-net"} copper on layer ${layer}` +
              `${createdId ? `, so '${createdId}' no longer exists` : ""}. The requested segment is covered by track(s) ` +
              `${coveringIds.join(", ")}; use those ids for later edits.`
          ]
        }
      };
    }

    if (op.action === "modify") {
      if (op.shape === "arc") {
        ensureApi("pcb_PrimitiveArc", "modify", eda);
        const modified = await eda.pcb_PrimitiveArc.modify(op.trackId, op.properties);
        if (modified === undefined || modified === null || modified === false) {
          throw apiError(
            "modify_failed",
            `pcb_PrimitiveArc.modify returned no arc for '${op.trackId}': EasyEDA did not find it or refused the change.` +
              ` ${NOT_APPLIED_HINT}`
          );
        }
      } else if (eda.pcb_PrimitiveLine?.modify) {
        await eda.pcb_PrimitiveLine.modify(op.trackId, op.properties);
      } else if (eda.pcb_PrimitiveTrack?.modify) {
        await eda.pcb_PrimitiveTrack.modify(op.trackId, op.properties);
      } else {
        ensureApi("pcb_PrimitiveLine", "modify", eda);
      }

      // Readback verification
      const { tracks } = await fetchPcbTracks(eda, { primitiveId: op.trackId, limit: 1 });
      const modifiedTrack = tracks[0];
      if (!modifiedTrack) {
        throw apiError("readback_failed", `Modified PCB track '${op.trackId}' could not be read back.`);
      }

      return {
        executed: true,
        readback: {
          action: "modifyTrack",
          primitiveId: op.trackId,
          before,
          track: modifiedTrack
        }
      };
    }

    if (op.action === "delete") {
      const shape: TrackShape = op.shape ?? "line";
      let method: string;
      let reported: unknown;
      if (shape === "arc") {
        ensureApi("pcb_PrimitiveArc", "delete", eda);
        // Returns true only when EasyEDA deleted every id it was given.
        reported = await eda.pcb_PrimitiveArc.delete([op.trackId]);
        method = "pcb_PrimitiveArc.delete";
      } else if (eda.pcb_PrimitiveLine?.delete) {
        // Returns true even when the canvas deleted nothing (pro-api 0.3.99), so only the readback decides.
        reported = await eda.pcb_PrimitiveLine.delete([op.trackId]);
        method = "pcb_PrimitiveLine.delete";
      } else if (eda.pcb_PrimitiveTrack?.delete) {
        reported = await eda.pcb_PrimitiveTrack.delete([op.trackId]);
        method = "pcb_PrimitiveTrack.delete";
      } else {
        ensureApi("pcb_PrimitiveLine", "delete", eda);
        method = "none";
      }

      // Readback verification: verify it is gone
      const { tracks } = await fetchPcbTracks(eda, { primitiveId: op.trackId, limit: 1 });
      if (tracks.length > 0) {
        throw apiError(
          "readback_failed",
          `PCB ${shape === "arc" ? "arc track" : "track"} '${op.trackId}' still exists after ${method}` +
            `${reported === false ? " (EasyEDA reported that it deleted nothing)" : ""}. ${NOT_APPLIED_HINT}`,
          { method, shape, reported }
        );
      }

      return {
        executed: true,
        readback: {
          action: "deleteTrack",
          primitiveId: op.trackId,
          shape,
          method,
          deleted: true
        }
      };
    }
  }

  if (op.entity === "via") {
    if (op.action === "create") {
      ensureApi("pcb_PrimitiveVia", "create", eda);
      // Official signature: create(net, x, y, holeDiameter, diameter, viaType?, designRuleBlindViaName?, solderMaskExpansion?, primitiveLock?)
      const res = await eda.pcb_PrimitiveVia.create(
        ...trimTrailingUndefined([
          op.net,
          op.x,
          op.y,
          op.holeDiameter ?? DEFAULT_VIA_HOLE_MIL,
          op.diameter ?? DEFAULT_VIA_DIAMETER_MIL,
          op.viaType,
          op.designRuleBlindViaName,
          undefined,
          op.primitiveLock
        ])
      );
      if (res === undefined || res === null || res === false) {
        throw apiError(
          "create_failed",
          "pcb_PrimitiveVia.create returned no primitive; EasyEDA did not create the via."
        );
      }

      const createdId = stringOrUndefined(
        getProp(res, "getState_PrimitiveId", ["primitiveId", "id", "uuid"]) ??
          (typeof res === "string" ? res : undefined)
      );

      // Readback verification. Without a returned id, only a same-net via at the requested position counts:
      // any other existing via is not evidence that this create worked.
      const { vias } = await fetchPcbVias(
        eda,
        createdId ? { primitiveId: createdId, limit: 1 } : { net: op.net, all: true }
      );

      const matchedVia = createdId
        ? vias.find((v) => v.primitiveId === createdId)
        : vias.find(
            (v) =>
              Math.abs(v.x - op.x) <= VIA_POSITION_TOLERANCE_MIL && Math.abs(v.y - op.y) <= VIA_POSITION_TOLERANCE_MIL
          );
      if (!matchedVia) {
        throw apiError(
          "readback_failed",
          createdId
            ? `Created PCB via '${createdId}' could not be verified on readback.`
            : `pcb_PrimitiveVia.create returned no primitive id and no ${op.net || "unnamed-net"} via is at (${op.x}, ${op.y}); the via could not be verified on readback.`
        );
      }

      return {
        executed: true,
        readback: {
          action: "createVia",
          primitiveId: matchedVia.primitiveId,
          method: "pcb_PrimitiveVia.create",
          via: matchedVia,
          ...(await viaPlaneAdvice(eda))
        }
      };
    }

    if (op.action === "modify") {
      ensureApi("pcb_PrimitiveVia", "modify", eda);
      await eda.pcb_PrimitiveVia.modify(op.viaId, op.properties);

      // Readback verification
      const { vias } = await fetchPcbVias(eda, { primitiveId: op.viaId, limit: 1 });
      const modifiedVia = vias[0];
      if (!modifiedVia) {
        throw apiError("readback_failed", `Modified PCB via '${op.viaId}' could not be read back.`);
      }

      return {
        executed: true,
        readback: {
          action: "modifyVia",
          primitiveId: op.viaId,
          before,
          via: modifiedVia,
          ...(await viaPlaneAdvice(eda))
        }
      };
    }

    if (op.action === "delete") {
      ensureApi("pcb_PrimitiveVia", "delete", eda);
      await eda.pcb_PrimitiveVia.delete([op.viaId]);

      // Readback verification
      const { vias } = await fetchPcbVias(eda, { primitiveId: op.viaId, limit: 1 });
      if (vias.length > 0) {
        throw apiError("readback_failed", `PCB via '${op.viaId}' still exists after delete operation.`);
      }

      return {
        executed: true,
        readback: {
          action: "deleteVia",
          primitiveId: op.viaId,
          deleted: true,
          ...(await viaPlaneAdvice(eda))
        }
      };
    }
  }

  throw apiError("invalid_parameters", "Unsupported operation for track/via execution.");
}
