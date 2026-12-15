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
import {
  CLEARANCE_NOT_APPLIED,
  COORDINATE_NOTE,
  assertNetExists,
  assertZoneOutline,
  buildModifyPlan,
  computeBounds,
  copperLayerName,
  createNativeZone,
  deleteNativeZone,
  describeCopperLayer,
  findPouredCopperLayer,
  hasNativeFillApi,
  hasNativePourApi,
  listNativeCopperZones,
  modifyNativeZone,
  parseCreateOptions,
  parseZoneKind,
  pointsToPolygonSource,
  readBoardCopperLayers,
  rebuildNativeCopper,
  resolveCopperLayer,
  resolveCopperLayers,
  resolveZoneFill,
  tryResolveCopperLayer,
  tryRebuildPour,
  type CopperZoneCreateOptions,
  type CopperZoneKind,
  type CopperZoneModifyPlan,
  type NormalizedCopperZone,
  type PourFillMethod
} from "./pcbCopperPour.js";
import type { EasyEdaApi } from "../types.js";

export type { NormalizedCopperZone } from "./pcbCopperPour.js";

export interface NormalizedKeepout {
  primitiveId: string;
  layer: string | number;
  keepoutType?: string;
  points: Array<{ x: number; y: number }>;
  vertexCount: number;
  bounds: {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    width: number;
    height: number;
  };
  locked?: boolean;
  raw?: Record<string, unknown>;
}

export type PcbCopperKeepoutOperation =
  | {
      entity: "copperZone";
      action: "create";
      /** Empty only for a static fill without a net. */
      net: string;
      layer: string | number;
      points: Array<{ x: number; y: number }>;
      clearance?: number;
      fillType?: string;
      /** "pour" / "fill" use the native API; absent means the legacy pcb_PrimitiveCopperArea path. */
      kind?: "pour" | "fill";
      pourFillMethod?: PourFillMethod;
      fillMode?: number;
      options?: CopperZoneCreateOptions;
      /** Display label of the layer for error messages, e.g. `Inner3 (layer 17)`. */
      layerLabel?: string;
    }
  | {
      entity: "copperZone";
      action: "modify";
      zoneId: string;
      properties: {
        net?: string;
        layer?: string | number;
        clearance?: number;
        fillType?: string;
        points?: Array<{ x: number; y: number }>;
        [key: string]: unknown;
      };
      zoneKind?: CopperZoneKind;
      plan?: CopperZoneModifyPlan;
    }
  | {
      entity: "copperZone";
      action: "delete";
      zoneId: string;
      zoneKind?: CopperZoneKind;
    }
  | {
      entity: "copperZone";
      action: "rebuild";
      zoneId?: string;
      /** One layer id, or several (`rebuildCopperRegionsByLayer` takes both); inner layers include plane copper. */
      layer?: number | number[];
      /** A plane zone id (not a primitive the API lists); its layer is refilled instead. */
      planeZoneId?: string;
    }
  | {
      entity: "keepout";
      action: "create";
      layer: string | number;
      points: Array<{ x: number; y: number }>;
      keepoutType?: string;
    }
  | {
      entity: "keepout";
      action: "modify";
      keepoutId: string;
      properties: {
        layer?: string | number;
        keepoutType?: string;
        points?: Array<{ x: number; y: number }>;
      };
    }
  | {
      entity: "keepout";
      action: "delete";
      keepoutId: string;
    };

function getProp(obj: any, getterNames: string | string[], propNames: string[]): any {
  if (!obj || typeof obj !== "object") return undefined;
  const getters = Array.isArray(getterNames) ? getterNames : [getterNames];
  for (const getter of getters) {
    if (typeof obj[getter] === "function") {
      try {
        const val = obj[getter]();
        if (val !== undefined && val !== null) return val;
      } catch {
        // ignore
      }
    }
  }
  for (const prop of propNames) {
    if (obj[prop] !== undefined && obj[prop] !== null) {
      return obj[prop];
    }
  }
  return undefined;
}

function parsePoints(rawPoints: unknown): Array<{ x: number; y: number }> {
  const arr = toArray(rawPoints);
  const result: Array<{ x: number; y: number }> = [];

  for (const item of arr) {
    if (Array.isArray(item) && item.length >= 2) {
      const x = numeric(item[0]);
      const y = numeric(item[1]);
      if (x !== undefined && y !== undefined) result.push({ x, y });
    } else if (isRecord(item)) {
      const x = numeric((item as any).x ?? (item as any).coordX);
      const y = numeric((item as any).y ?? (item as any).coordY);
      if (x !== undefined && y !== undefined) result.push({ x, y });
    }
  }
  return result;
}

export function normalizeCopperZone(raw: unknown, includeRaw = false): NormalizedCopperZone | null {
  if (!raw || typeof raw !== "object") return null;

  const primitiveId = String(getProp(raw, "getState_PrimitiveId", ["primitiveId", "id", "uuid"]) ?? "");
  if (!primitiveId) return null;

  const net = stringOrUndefined(getProp(raw, "getState_Net", ["net", "netName"]));
  const layer = getProp(raw, "getState_Layer", ["layer", "layerId"]) ?? 1;
  const clearance = numeric(getProp(raw, "getState_Clearance", ["clearance", "clearanceWidth", "spacing"]));
  const fillType =
    stringOrUndefined(
      getProp(raw, ["getState_FillType", "getState_FillStyle"], ["fillType", "fillStyle", "fill", "pourType"])
    ) ?? "solid";
  const isPoured = Boolean(getProp(raw, "getState_IsPoured", ["isPoured", "poured", "rebuilt"]) ?? true);
  const locked = Boolean(getProp(raw, "getState_PrimitiveLock", ["locked", "primitiveLock"]));

  const rawPath = getProp(
    raw,
    ["getState_Path", "getState_Points", "getState_Contour"],
    ["path", "points", "coordinates", "contour"]
  );
  const points = parsePoints(rawPath);
  const bounds = computeBounds(points);

  return {
    primitiveId,
    kind: "legacy",
    net,
    layer,
    clearance,
    fillType,
    isPoured,
    points,
    vertexCount: points.length,
    bounds,
    locked,
    ...(includeRaw ? { raw: sanitize(raw) as Record<string, unknown> } : {})
  };
}

export function normalizeKeepout(raw: unknown, includeRaw = false): NormalizedKeepout | null {
  if (!raw || typeof raw !== "object") return null;

  const primitiveId = String(getProp(raw, "getState_PrimitiveId", ["primitiveId", "id", "uuid"]) ?? "");
  if (!primitiveId) return null;

  const layer = getProp(raw, "getState_Layer", ["layer", "layerId"]) ?? "all";
  const keepoutType =
    stringOrUndefined(getProp(raw, "getState_KeepoutType", ["keepoutType", "type", "restrictionType"])) ?? "all";
  const locked = Boolean(getProp(raw, "getState_PrimitiveLock", ["locked", "primitiveLock"]));

  const rawPath = getProp(
    raw,
    ["getState_Path", "getState_Points", "getState_Contour"],
    ["path", "points", "coordinates", "contour"]
  );
  const points = parsePoints(rawPath);
  const bounds = computeBounds(points);

  return {
    primitiveId,
    layer,
    keepoutType,
    points,
    vertexCount: points.length,
    bounds,
    locked,
    ...(includeRaw ? { raw: sanitize(raw) as Record<string, unknown> } : {})
  };
}

export type CopperZoneSource = "pcb_PrimitivePour" | "pcb_PrimitiveCopperArea" | "none";

/**
 * Lists copper zones: native pours and copper-layer fills (`pcb_PrimitivePour`, `pcb_PrimitiveFill`), or the legacy
 * `pcb_PrimitiveCopperArea` class when only that exists. `pcb_PrimitiveRegion` is not a copper zone (it is a rule area
 * / keepout), so it is no longer scanned here.
 */
export async function fetchPcbCopperZones(
  eda: EasyEdaApi,
  filters: { net?: string; layer?: string | number; primitiveId?: string; limit?: number; includeRaw?: boolean } = {}
): Promise<{ total: number; count: number; zones: NormalizedCopperZone[]; source: CopperZoneSource }> {
  let zones: NormalizedCopperZone[] = [];
  let source: CopperZoneSource = "none";

  const native = await listNativeCopperZones(eda, filters.includeRaw);
  if (native) {
    zones = native;
    source = "pcb_PrimitivePour";
  } else if (eda.pcb_PrimitiveCopperArea?.getAll) {
    zones = toArray(await eda.pcb_PrimitiveCopperArea.getAll())
      .map((item) => normalizeCopperZone(item, filters.includeRaw))
      .filter((z): z is NormalizedCopperZone => z !== null);
    source = "pcb_PrimitiveCopperArea";
  }

  const total = zones.length;

  if (filters.primitiveId) {
    const id = filters.primitiveId.toLowerCase();
    zones = zones.filter((z) => z.primitiveId.toLowerCase() === id);
  }
  if (filters.net) {
    const net = filters.net.toLowerCase();
    zones = zones.filter((z) => z.net?.toLowerCase() === net);
  }
  if (filters.layer !== undefined) {
    const layerStr = String(filters.layer).toLowerCase();
    const layerId = tryResolveCopperLayer(filters.layer);
    zones = zones.filter(
      (z) => String(z.layer).toLowerCase() === layerStr || (layerId !== undefined && z.layer === layerId)
    );
  }

  const limit = filters.limit && filters.limit > 0 ? Math.min(filters.limit, 500) : 100;
  const count = zones.length;
  const limitedZones = zones.slice(0, limit);

  return { total, count, zones: limitedZones, source };
}

export async function fetchPcbKeepouts(
  eda: EasyEdaApi,
  filters: { layer?: string | number; primitiveId?: string; limit?: number; includeRaw?: boolean } = {}
): Promise<{ total: number; count: number; keepouts: NormalizedKeepout[] }> {
  let rawList: unknown[] = [];
  if (eda.pcb_PrimitiveKeepout?.getAll) {
    rawList = toArray(await eda.pcb_PrimitiveKeepout.getAll());
  } else if (eda.pcb_PrimitiveRegion?.getAll) {
    const regions = toArray(await eda.pcb_PrimitiveRegion.getAll());
    rawList = regions.filter((r: any) => {
      const type = String(getProp(r, "getState_Type", ["type", "regionType"]) ?? "").toLowerCase();
      return type.includes("keepout") || type.includes("restriction");
    });
  }

  let keepouts = rawList
    .map((item) => normalizeKeepout(item, filters.includeRaw))
    .filter((k): k is NormalizedKeepout => k !== null);

  const total = keepouts.length;

  if (filters.primitiveId) {
    const id = filters.primitiveId.toLowerCase();
    keepouts = keepouts.filter((k) => k.primitiveId.toLowerCase() === id);
  }
  if (filters.layer !== undefined && String(filters.layer).toLowerCase() !== "all") {
    const layerStr = String(filters.layer).toLowerCase();
    keepouts = keepouts.filter(
      (k) => String(k.layer).toLowerCase() === layerStr || String(k.layer).toLowerCase() === "all"
    );
  }

  const limit = filters.limit && filters.limit > 0 ? Math.min(filters.limit, 500) : 100;
  const count = keepouts.length;
  const limitedKeepouts = keepouts.slice(0, limit);

  return { total, count, keepouts: limitedKeepouts };
}

export async function preparePcbCopperKeepoutMutation(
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
    throw apiError("wrong_document", "Copper zone and keepout mutations require an active PCB document.");
  }

  const entity = String(params.entity ?? "").toLowerCase();
  const action = String(params.action ?? "").toLowerCase();

  if (!["copperzone", "keepout"].includes(entity)) {
    throw apiError("invalid_parameters", "Parameter 'entity' must be 'copperZone' or 'keepout'.");
  }
  if (!["create", "modify", "delete", "rebuild"].includes(action)) {
    throw apiError("invalid_parameters", "Parameter 'action' must be 'create', 'modify', 'delete', or 'rebuild'.");
  }

  if (entity === "copperzone") {
    return prepareCopperZoneMutation(eda, params, currentTarget, action);
  }

  if (entity === "keepout") {
    if (action === "create") {
      const layer = params.layer ?? "all";
      let points = parsePoints(params.points);

      if (points.length === 0 && params.x !== undefined && params.y !== undefined && params.width && params.height) {
        const x = Number(params.x);
        const y = Number(params.y);
        const w = Number(params.width);
        const h = Number(params.height);
        points = [
          { x, y },
          { x: x + w, y },
          { x: x + w, y: y + h },
          { x, y: y + h }
        ];
      }

      if (points.length < 3) {
        throw apiError(
          "missing_parameters",
          "Keepout requires 'points' with at least 3 vertices (or x, y, width, height)."
        );
      }

      const keepoutType = stringOrUndefined(params.keepoutType) ?? "all";
      const bounds = computeBounds(points);

      const impact = `Creates keepout area on layer ${layer} (type: ${keepoutType}, area: ${bounds.width * bounds.height}mm²).`;
      const operation: PcbCopperKeepoutOperation = {
        entity: "keepout",
        action: "create",
        layer,
        points,
        keepoutType
      };

      const record = extensionMutations.prepare({
        domain: "pcb",
        action: "createKeepout",
        target: currentTarget,
        operation,
        before: { exists: false },
        requestedAfter: { layer, points, keepoutType, bounds },
        changedKeys: ["layer", "points", "keepoutType"],
        scope: `keepout:create:layer=${layer}:type=${keepoutType}`,
        impact,
        ttlMs: 5 * 60_000
      });

      return {
        mutationId: record.mutationId,
        confirmation: record.confirmation,
        action: "createKeepout",
        target: record.target,
        preview: record.preview,
        expiresAt: record.expiresAt
      };
    }

    if (action === "modify") {
      const keepoutId = pickString(params, ["keepoutId", "primitiveId", "id"]);
      if (!keepoutId) {
        throw apiError("missing_parameters", "Keepout modification requires 'keepoutId'.");
      }
      const properties = isRecord(params.properties) ? (params.properties as Record<string, any>) : {};
      const changedKeys = Object.keys(properties);
      if (changedKeys.length === 0) {
        throw apiError("missing_parameters", "Keepout modification requires non-empty 'properties' object.");
      }

      const { keepouts } = await fetchPcbKeepouts(eda, { primitiveId: keepoutId, limit: 1 });
      const currentKeepout = keepouts[0];
      if (!currentKeepout) {
        throw apiError("not_found", `Keepout with primitiveId '${keepoutId}' not found on active PCB.`);
      }

      const impact = `Modifies keepout ${keepoutId} (Layer: ${currentKeepout.layer}, Type: ${currentKeepout.keepoutType}) changing fields: ${changedKeys.join(", ")}.`;
      const operation: PcbCopperKeepoutOperation = {
        entity: "keepout",
        action: "modify",
        keepoutId,
        properties
      };

      const record = extensionMutations.prepare({
        domain: "pcb",
        action: "modifyKeepout",
        target: currentTarget,
        operation,
        before: currentKeepout,
        requestedAfter: { ...currentKeepout, ...properties },
        changedKeys,
        scope: `keepout:modify:${keepoutId}`,
        impact,
        ttlMs: 5 * 60_000
      });

      return {
        mutationId: record.mutationId,
        confirmation: record.confirmation,
        action: "modifyKeepout",
        target: record.target,
        preview: record.preview,
        expiresAt: record.expiresAt
      };
    }

    if (action === "delete") {
      const keepoutId = pickString(params, ["keepoutId", "primitiveId", "id"]);
      if (!keepoutId) {
        throw apiError("missing_parameters", "Keepout deletion requires 'keepoutId'.");
      }

      const { keepouts } = await fetchPcbKeepouts(eda, { primitiveId: keepoutId, limit: 1 });
      const currentKeepout = keepouts[0];
      if (!currentKeepout) {
        throw apiError("not_found", `Keepout with primitiveId '${keepoutId}' not found on active PCB.`);
      }

      const impact = `Destructively deletes keepout ${keepoutId} (Layer: ${currentKeepout.layer}, Type: ${currentKeepout.keepoutType}).`;
      const operation: PcbCopperKeepoutOperation = {
        entity: "keepout",
        action: "delete",
        keepoutId
      };

      const record = extensionMutations.prepare({
        domain: "pcb",
        action: "deleteKeepout",
        target: currentTarget,
        operation,
        before: currentKeepout,
        requestedAfter: { exists: false },
        changedKeys: ["deleted"],
        scope: `keepout:delete:${keepoutId}`,
        impact,
        ttlMs: 5 * 60_000
      });

      return {
        mutationId: record.mutationId,
        confirmation: record.confirmation,
        action: "deleteKeepout",
        target: record.target,
        preview: record.preview,
        expiresAt: record.expiresAt
      };
    }
  }

  throw apiError("invalid_parameters", `Unsupported copper/keepout mutation operation '${entity}:${action}'.`);
}

export async function executePcbCopperKeepoutMutation(
  api: () => EasyEdaApi,
  op: PcbCopperKeepoutOperation,
  before?: unknown
): Promise<{ executed: boolean; readback: Record<string, unknown> }> {
  const eda = api();

  if (op.entity === "copperZone") {
    return executeCopperZoneMutation(eda, op, before);
  }

  if (op.entity === "keepout") {
    if (op.action === "create") {
      let createdId: string | undefined;

      if (eda.pcb_PrimitiveKeepout?.create) {
        const res = await eda.pcb_PrimitiveKeepout.create({
          layer: op.layer,
          path: op.points,
          keepoutType: op.keepoutType
        });
        createdId = stringOrUndefined(
          getProp(res, "getState_PrimitiveId", ["primitiveId", "id", "uuid"]) ??
            (typeof res === "string" ? res : undefined)
        );
      } else if (eda.pcb_PrimitiveRegion?.create) {
        const res = await eda.pcb_PrimitiveRegion.create({
          type: "keepout",
          layer: op.layer,
          path: op.points,
          keepoutType: op.keepoutType
        });
        createdId = stringOrUndefined(
          getProp(res, "getState_PrimitiveId", ["primitiveId", "id", "uuid"]) ??
            (typeof res === "string" ? res : undefined)
        );
      } else {
        ensureApi("pcb_PrimitiveKeepout", "create", eda);
      }

      // Readback verification
      const { keepouts } = await fetchPcbKeepouts(eda, {
        layer: op.layer,
        primitiveId: createdId,
        limit: 10
      });

      // Without a returned id there is no proof of creation: an existing keepout is not evidence.
      const matchedKeepout = createdId ? keepouts.find((k) => k.primitiveId === createdId) : undefined;
      if (!matchedKeepout) {
        throw apiError(
          "readback_failed",
          createdId
            ? `Created keepout '${createdId}' could not be verified on readback.`
            : "Keepout create returned no primitive id, so the new keepout could not be verified on readback."
        );
      }

      return {
        executed: true,
        readback: {
          action: "createKeepout",
          primitiveId: matchedKeepout.primitiveId,
          keepout: matchedKeepout
        }
      };
    }

    if (op.action === "modify") {
      if (eda.pcb_PrimitiveKeepout?.modify) {
        await eda.pcb_PrimitiveKeepout.modify(op.keepoutId, op.properties);
      } else if (eda.pcb_PrimitiveRegion?.modify) {
        await eda.pcb_PrimitiveRegion.modify(op.keepoutId, op.properties);
      } else {
        ensureApi("pcb_PrimitiveKeepout", "modify", eda);
      }

      // Readback verification
      const { keepouts } = await fetchPcbKeepouts(eda, { primitiveId: op.keepoutId, limit: 1 });
      const modifiedKeepout = keepouts[0];
      if (!modifiedKeepout) {
        throw apiError("readback_failed", `Modified keepout '${op.keepoutId}' could not be read back.`);
      }

      return {
        executed: true,
        readback: {
          action: "modifyKeepout",
          primitiveId: op.keepoutId,
          before,
          keepout: modifiedKeepout
        }
      };
    }

    if (op.action === "delete") {
      if (eda.pcb_PrimitiveKeepout?.delete) {
        await eda.pcb_PrimitiveKeepout.delete([op.keepoutId]);
      } else if (eda.pcb_PrimitiveRegion?.delete) {
        await eda.pcb_PrimitiveRegion.delete([op.keepoutId]);
      } else {
        ensureApi("pcb_PrimitiveKeepout", "delete", eda);
      }

      // Readback verification
      const { keepouts } = await fetchPcbKeepouts(eda, { primitiveId: op.keepoutId, limit: 1 });
      if (keepouts.length > 0) {
        throw apiError("readback_failed", `Keepout '${op.keepoutId}' still exists after delete operation.`);
      }

      return {
        executed: true,
        readback: {
          action: "deleteKeepout",
          primitiveId: op.keepoutId,
          deleted: true
        }
      };
    }
  }

  throw apiError("invalid_parameters", "Unsupported operation for copper/keepout execution.");
}

type CopperZoneOperation = Extract<PcbCopperKeepoutOperation, { entity: "copperZone" }>;
type DocumentTarget = ReturnType<typeof extractDocumentIdentity>;
const PREVIEW_TTL_MS = 5 * 60_000;

function preparedResult(
  record: { mutationId: string; confirmation: string; target: unknown; preview: unknown; expiresAt: string },
  action: string,
  warnings: string[] = []
): Record<string, unknown> {
  return {
    mutationId: record.mutationId,
    confirmation: record.confirmation,
    action,
    target: record.target,
    preview: record.preview,
    expiresAt: record.expiresAt,
    ...(warnings.length > 0 ? { warnings } : {})
  };
}

/** Reads `points`, or builds a rectangle from the `x`, `y`, `width`, `height` shortcut. */
function zonePointsFromParams(params: Record<string, any>): Array<{ x: number; y: number }> {
  const points = parsePoints(params.points);
  if (points.length === 0 && params.x !== undefined && params.y !== undefined && params.width && params.height) {
    const x = Number(params.x);
    const y = Number(params.y);
    const w = Number(params.width);
    const h = Number(params.height);
    return [
      { x, y },
      { x: x + w, y },
      { x: x + w, y: y + h },
      { x, y: y + h }
    ];
  }
  return points;
}

function zoneLabel(zone: NormalizedCopperZone): string {
  const kind = zone.kind === "fill" ? "static copper fill" : "copper pour";
  return `${kind} ${zone.primitiveId} (net: ${zone.net ?? "none"}, layer: ${zone.layerName ?? zone.layer})`;
}

function hasAnyRebuildApi(eda: EasyEdaApi): boolean {
  const pour = eda.pcb_PrimitivePour;
  return Boolean(
    pour?.rebuildAllCopperRegions ||
    pour?.rebuildCopperRegions ||
    pour?.rebuildCopperRegionsByLayer ||
    pour?.get ||
    eda.pcb_Document?.rebuildAllCopperArea ||
    eda.pcb_Document?.rebuildCopperArea ||
    eda.pcb_Document?.rebuildCopper ||
    eda.pcb_PrimitiveCopperArea?.rebuildAll ||
    eda.pcb_PrimitiveCopperArea?.rebuild
  );
}

async function findCopperZone(eda: EasyEdaApi, zoneId: string): Promise<NormalizedCopperZone> {
  const { zones } = await fetchPcbCopperZones(eda, { primitiveId: zoneId, limit: 1 });
  const zone = zones[0];
  if (!zone) {
    throw apiError("not_found", `Copper zone with primitiveId '${zoneId}' not found on active PCB.`);
  }
  return zone;
}

async function prepareCopperZoneMutation(
  eda: EasyEdaApi,
  params: Record<string, any>,
  currentTarget: DocumentTarget,
  action: string
): Promise<Record<string, unknown>> {
  if (action === "create") {
    const extra = isRecord(params.properties) ? (params.properties as Record<string, unknown>) : undefined;
    const fillSpec = resolveZoneFill(params.fillType ?? extra?.fillType, parseZoneKind(params.kind ?? extra?.kind));
    const net = stringOrUndefined(params.net);
    const points = zonePointsFromParams(params);
    if (points.length < 3) {
      throw apiError(
        "missing_parameters",
        "Copper zone requires 'points' with at least 3 vertices (or x, y, width, height)."
      );
    }
    const clearance = numeric(params.clearance);
    const native = fillSpec.kind === "pour" ? hasNativePourApi(eda) : hasNativeFillApi(eda);

    if (!native) {
      if (fillSpec.kind === "fill" || !eda.pcb_PrimitiveCopperArea?.create) {
        throw apiError(
          "api_unavailable",
          fillSpec.kind === "fill"
            ? "EasyEDA Pro API eda.pcb_PrimitiveFill.create / eda.pcb_MathPolygon.createPolygon is unavailable in this context."
            : "EasyEDA Pro API eda.pcb_PrimitivePour.create / eda.pcb_MathPolygon.createPolygon is unavailable in this context."
        );
      }
      // Legacy pcb_PrimitiveCopperArea path, kept for builds that only expose that class.
      if (!net) throw apiError("missing_parameters", "Copper zone creation requires 'net'.");
      const layer = params.layer ?? 1;
      const fillType = stringOrUndefined(params.fillType) ?? "solid";
      const bounds = computeBounds(points);
      const operation: CopperZoneOperation = {
        entity: "copperZone",
        action: "create",
        net,
        layer,
        points,
        ...(clearance !== undefined ? { clearance } : {}),
        fillType
      };
      const record = extensionMutations.prepare({
        domain: "pcb",
        action: "createCopperZone",
        target: currentTarget,
        operation,
        before: { exists: false },
        requestedAfter: { net, layer, points, clearance, fillType, bounds },
        changedKeys: ["net", "layer", "points", "clearance", "fillType"],
        scope: `copperZone:create:layer=${layer}:net=${net}`,
        impact: `Creates copper zone on layer ${layer} (Net: ${net}, fill: ${fillType}) through legacy pcb_PrimitiveCopperArea.`,
        ttlMs: PREVIEW_TTL_MS
      });
      return preparedResult(record, "createCopperZone");
    }

    if (fillSpec.kind === "pour" && !net) {
      throw apiError("missing_parameters", "Copper pour creation requires 'net' (an existing net name).");
    }
    const layer = resolveCopperLayer(params.layer, 1);
    assertZoneOutline(points);
    const boardLayers = await readBoardCopperLayers(eda);
    if (boardLayers.length > 0 && !boardLayers.some((item) => item.id === layer)) {
      throw apiError(
        "invalid_parameters",
        `${describeCopperLayer(layer)} is not in this board's layer stack, so EasyEDA would refuse the ${fillSpec.kind}. ` +
          `Board copper layers: ${boardLayers.map((item) => describeCopperLayer(item.id, boardLayers)).join(", ")}.`
      );
    }
    if (net) await assertNetExists(eda, net);
    const options = parseCreateOptions(extra, fillSpec.kind);
    const warnings = clearance !== undefined ? [CLEARANCE_NOT_APPLIED] : [];
    const bounds = computeBounds(points);
    const layerName = copperLayerName(layer) ?? String(layer);
    const layerLabel = describeCopperLayer(layer, boardLayers);
    const fillLabel = fillSpec.kind === "pour" ? (fillSpec.pourFillMethod ?? "solid") : "fill";
    const polygonSource = pointsToPolygonSource(points);

    const impact =
      `${fillSpec.kind === "pour" ? "Creates a copper pour" : "Creates a static copper fill"} on ${layerLabel}, ` +
      `${net ? `net ${net}` : "no net"}, fill ${fillLabel}, ${points.length} vertices, ` +
      `bounds ${bounds.width} x ${bounds.height} from (${bounds.minX}, ${bounds.minY}) in native PCB units (mil)` +
      `${options.rebuild ? ", then refills this pour" : ""}.` +
      (fillSpec.kind === "fill"
        ? " A static fill is solid copper exactly inside the outline, with no clearance to other nets: run DRC after."
        : "") +
      (warnings.length > 0 ? ` Note: ${warnings.join(" ")}` : "");

    const operation: CopperZoneOperation = {
      entity: "copperZone",
      action: "create",
      net: net ?? "",
      layer,
      points,
      fillType: fillLabel,
      kind: fillSpec.kind,
      ...(fillSpec.pourFillMethod ? { pourFillMethod: fillSpec.pourFillMethod } : {}),
      ...(fillSpec.fillMode !== undefined ? { fillMode: fillSpec.fillMode } : {}),
      ...(clearance !== undefined ? { clearance } : {}),
      options,
      layerLabel
    };

    const record = extensionMutations.prepare({
      domain: "pcb",
      action: "createCopperZone",
      target: currentTarget,
      operation,
      before: { exists: false },
      requestedAfter: {
        kind: fillSpec.kind,
        net: net ?? null,
        layer,
        layerName,
        fillType: fillLabel,
        points,
        bounds,
        options,
        polygonSource,
        coordinateNote: COORDINATE_NOTE
      },
      changedKeys: ["kind", "net", "layer", "points", "fillType", ...Object.keys(options)],
      scope: `copperZone:create:${fillSpec.kind}:layer=${layer}:net=${net ?? "none"}`,
      impact,
      ttlMs: PREVIEW_TTL_MS
    });
    return preparedResult(record, "createCopperZone", warnings);
  }

  if (action === "modify") {
    const zoneId = pickString(params, ["zoneId", "primitiveId", "id"]);
    if (!zoneId) {
      throw apiError("missing_parameters", "Copper zone modification requires 'zoneId'.");
    }
    const properties = isRecord(params.properties) ? (params.properties as Record<string, any>) : {};
    const changedKeys = Object.keys(properties);
    if (changedKeys.length === 0) {
      throw apiError("missing_parameters", "Copper zone modification requires non-empty 'properties' object.");
    }
    const currentZone = await findCopperZone(eda, zoneId);

    if (currentZone.kind === "pour" || currentZone.kind === "fill") {
      const { plan, warnings } = buildModifyPlan(currentZone.kind, properties, parsePoints);
      if (plan.net) await assertNetExists(eda, plan.net);
      const requestedAfter: Record<string, unknown> = { ...currentZone };
      if (plan.net !== undefined) requestedAfter.net = plan.net;
      if (plan.layer !== undefined) {
        requestedAfter.layer = plan.layer;
        requestedAfter.layerName = copperLayerName(plan.layer);
      }
      if (plan.points) {
        requestedAfter.points = plan.points;
        requestedAfter.vertexCount = plan.points.length;
        requestedAfter.bounds = computeBounds(plan.points);
        requestedAfter.polygonSource = pointsToPolygonSource(plan.points);
      }
      if (plan.pourFillMethod) requestedAfter.fillType = plan.pourFillMethod;
      if (plan.fillMode !== undefined) requestedAfter.fillType = "fill";
      for (const key of ["preserveSilos", "pourName", "pourPriority", "lineWidth"] as const) {
        if (plan[key] !== undefined) requestedAfter[key] = plan[key];
      }
      if (plan.primitiveLock !== undefined) requestedAfter.locked = plan.primitiveLock;

      const operation: CopperZoneOperation = {
        entity: "copperZone",
        action: "modify",
        zoneId,
        properties,
        zoneKind: currentZone.kind,
        plan
      };
      const record = extensionMutations.prepare({
        domain: "pcb",
        action: "modifyCopperZone",
        target: currentTarget,
        operation,
        before: currentZone,
        requestedAfter,
        changedKeys,
        scope: `copperZone:modify:${zoneId}`,
        impact:
          `Modifies ${zoneLabel(currentZone)} changing: ${changedKeys.join(", ")}` +
          `${plan.rebuild ? "; then refills it" : ""}.` +
          (warnings.length > 0 ? ` Note: ${warnings.join(" ")}` : ""),
        ttlMs: PREVIEW_TTL_MS
      });
      return preparedResult(record, "modifyCopperZone", warnings);
    }

    const operation: CopperZoneOperation = {
      entity: "copperZone",
      action: "modify",
      zoneId,
      properties,
      zoneKind: currentZone.kind
    };
    const record = extensionMutations.prepare({
      domain: "pcb",
      action: "modifyCopperZone",
      target: currentTarget,
      operation,
      before: currentZone,
      requestedAfter: { ...currentZone, ...properties },
      changedKeys,
      scope: `copperZone:modify:${zoneId}`,
      impact: `Modifies copper zone ${zoneId} (Net: ${currentZone.net ?? "none"}, Layer: ${currentZone.layer}) changing fields: ${changedKeys.join(", ")}.`,
      ttlMs: PREVIEW_TTL_MS
    });
    return preparedResult(record, "modifyCopperZone");
  }

  if (action === "delete") {
    const zoneId = pickString(params, ["zoneId", "primitiveId", "id"]);
    if (!zoneId) {
      throw apiError("missing_parameters", "Copper zone deletion requires 'zoneId'.");
    }
    const currentZone = await findCopperZone(eda, zoneId);
    const operation: CopperZoneOperation = {
      entity: "copperZone",
      action: "delete",
      zoneId,
      zoneKind: currentZone.kind
    };
    const record = extensionMutations.prepare({
      domain: "pcb",
      action: "deleteCopperZone",
      target: currentTarget,
      operation,
      before: currentZone,
      requestedAfter: { exists: false },
      changedKeys: ["deleted"],
      scope: `copperZone:delete:${zoneId}`,
      impact: `Destructively deletes ${zoneLabel(currentZone)}${currentZone.kind === "pour" ? " and its poured copper" : ""}.`,
      ttlMs: PREVIEW_TTL_MS
    });
    return preparedResult(record, "deleteCopperZone");
  }

  if (action === "rebuild") {
    if (!hasAnyRebuildApi(eda)) {
      throw apiError(
        "api_unavailable",
        "EasyEDA Pro API eda.pcb_PrimitivePour.rebuildAllCopperRegions / rebuildCopperRegions is unavailable in this context."
      );
    }
    const requestedZoneId = pickString(params, ["zoneId", "primitiveId", "id"]);
    const boardLayers = await readBoardCopperLayers(eda);
    let layers = params.layer !== undefined ? resolveCopperLayers(params.layer, boardLayers) : [];
    const { zones } = await fetchPcbCopperZones(eda, { limit: 500 });
    let zoneId = requestedZoneId;
    let planeZoneId: string | undefined;
    if (requestedZoneId) {
      const { zones: matches } = await fetchPcbCopperZones(eda, { primitiveId: requestedZoneId, limit: 1 });
      const zone = matches[0];
      if (zone?.kind === "fill") {
        throw apiError("invalid_parameters", `'${requestedZoneId}' is a static copper fill; only pours are refilled.`);
      }
      if (!zone) {
        // Plane zones (inner plane layers) are not primitives the API lists; refill their layer instead.
        const pouredLayer = layers.length ? undefined : await findPouredCopperLayer(eda, requestedZoneId);
        if (pouredLayer !== undefined) layers = [pouredLayer];
        if (!layers.length) {
          const planes = boardLayers.filter((layer) => layer.plane);
          const planeHint = planes.length
            ? ` If it is a plane zone (DRC "Plane Zone"), EasyEDA has no per-zone refill: rebuild its layer instead with layer: ${planes
                .map((layer) => `${layer.id} (${layer.name})`)
                .join(" or ")}, or layer: "planes" for all plane layers.`
            : " Plane zones are refilled by layer: pass layer (e.g. 15 for Inner1) instead of zoneId.";
          throw apiError(
            "not_found",
            `Copper zone with primitiveId '${requestedZoneId}' is not a copper pour or fill on the active PCB.${planeHint}`
          );
        }
        planeZoneId = requestedZoneId;
        zoneId = undefined;
      }
    }
    const layer = zoneId ? undefined : layers.length === 1 ? layers[0] : layers.length ? layers : undefined;
    const layerList = layers.map((id) => describeCopperLayer(id, boardLayers)).join(", ");
    const pours = zones.filter((z) => z.kind !== "fill");
    const impact = zoneId
      ? `Refills copper pour ${zoneId}.`
      : planeZoneId
        ? `Refills all copper on ${layerList}, including plane zone ${planeZoneId}. EasyEDA has no per-zone plane refill, so the whole layer is refilled.`
        : layer !== undefined
          ? `Refills all copper pours and plane copper on ${layerList}.`
          : `Refills all copper pours across the entire PCB (${pours.length} pour(s)), including inner plane copper.`;

    const operation: CopperZoneOperation = {
      entity: "copperZone",
      action: "rebuild",
      ...(zoneId ? { zoneId } : {}),
      ...(layer !== undefined ? { layer } : {}),
      ...(planeZoneId ? { planeZoneId } : {})
    };
    const record = extensionMutations.prepare({
      domain: "pcb",
      action: "rebuildCopper",
      target: currentTarget,
      operation,
      before: {
        totalZones: zones.length,
        zones: zones.map((z) => ({ id: z.primitiveId, net: z.net, kind: z.kind, isPoured: z.isPoured }))
      },
      requestedAfter: { rebuilt: true, zoneId, layer, ...(planeZoneId ? { planeZoneId } : {}) },
      changedKeys: ["rebuilt"],
      scope: zoneId
        ? `copperZone:rebuild:${zoneId}`
        : layer !== undefined
          ? `copperZone:rebuild:layer=${layers.join(",")}`
          : `copperZone:rebuild:all`,
      impact,
      ttlMs: PREVIEW_TTL_MS
    });
    return preparedResult(record, "rebuildCopper");
  }

  throw apiError("invalid_parameters", `Unsupported copper zone mutation action '${action}'.`);
}

async function executeCopperZoneMutation(
  eda: EasyEdaApi,
  op: CopperZoneOperation,
  before?: unknown
): Promise<{ executed: boolean; readback: Record<string, unknown> }> {
  if (op.action === "create") {
    if (op.kind === "pour" || op.kind === "fill") {
      const layer = typeof op.layer === "number" ? op.layer : resolveCopperLayer(op.layer);
      const created = await createNativeZone(eda, {
        kind: op.kind,
        net: op.net || undefined,
        layer,
        points: op.points,
        pourFillMethod: op.pourFillMethod,
        fillMode: op.fillMode,
        options: op.options ?? {},
        layerLabel: op.layerLabel
      });
      const rebuild =
        op.kind === "pour" && op.options?.rebuild !== false
          ? await tryRebuildPour(eda, created.createdId, created.created)
          : undefined;
      const { zones } = await fetchPcbCopperZones(eda, { primitiveId: created.createdId, limit: 1 });
      const zone = zones[0];
      if (!zone) {
        throw apiError(
          "readback_failed",
          `Created ${op.kind} '${created.createdId}' could not be read back from the PCB.`
        );
      }
      const warnings = op.clearance !== undefined ? [CLEARANCE_NOT_APPLIED] : [];
      return {
        executed: true,
        readback: {
          action: "createCopperZone",
          primitiveId: created.createdId,
          kind: op.kind,
          method: created.method,
          zone,
          polygonSource: created.polygonSource,
          ...(rebuild ? { rebuild } : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
          coordinateNote: COORDINATE_NOTE
        }
      };
    }

    // Legacy pcb_PrimitiveCopperArea path.
    let createdId: string | undefined;
    if (eda.pcb_PrimitiveCopperArea?.create) {
      const res = await eda.pcb_PrimitiveCopperArea.create({
        net: op.net,
        layer: op.layer,
        path: op.points,
        clearance: op.clearance,
        fillType: op.fillType
      });
      createdId = stringOrUndefined(
        getProp(res, "getState_PrimitiveId", ["primitiveId", "id", "uuid"]) ??
          (typeof res === "string" ? res : undefined)
      );
    } else {
      ensureApi("pcb_PrimitivePour", "create", eda);
    }
    const { zones } = await fetchPcbCopperZones(eda, {
      net: op.net,
      layer: op.layer,
      primitiveId: createdId,
      limit: 10
    });
    // Without a returned id there is no proof of creation: an existing zone is not evidence.
    const matchedZone = createdId ? zones.find((z) => z.primitiveId === createdId) : undefined;
    if (!matchedZone) {
      throw apiError(
        "readback_failed",
        createdId
          ? `Created copper zone '${createdId}' could not be verified on readback.`
          : "Copper zone create returned no primitive id, so the new zone could not be verified on readback."
      );
    }
    return {
      executed: true,
      readback: { action: "createCopperZone", primitiveId: matchedZone.primitiveId, zone: matchedZone }
    };
  }

  if (op.action === "modify") {
    let extra: Record<string, unknown> = {};
    if ((op.zoneKind === "pour" || op.zoneKind === "fill") && op.plan) {
      const res = await modifyNativeZone(eda, op.zoneKind, op.zoneId, op.plan);
      const rebuild = op.zoneKind === "pour" && op.plan.rebuild ? await tryRebuildPour(eda, op.zoneId) : undefined;
      extra = {
        kind: op.zoneKind,
        method: res.method,
        ...(res.polygonSource ? { polygonSource: res.polygonSource } : {}),
        ...(rebuild ? { rebuild } : {}),
        ...(op.properties.clearance !== undefined ? { warnings: [CLEARANCE_NOT_APPLIED] } : {})
      };
    } else if (eda.pcb_PrimitiveCopperArea?.modify) {
      await eda.pcb_PrimitiveCopperArea.modify(op.zoneId, op.properties);
    } else {
      ensureApi("pcb_PrimitivePour", "modify", eda);
    }

    const { zones } = await fetchPcbCopperZones(eda, { primitiveId: op.zoneId, limit: 1 });
    const modifiedZone = zones[0];
    if (!modifiedZone) {
      throw apiError("readback_failed", `Modified copper zone '${op.zoneId}' could not be read back.`);
    }
    return {
      executed: true,
      readback: { action: "modifyCopperZone", primitiveId: op.zoneId, before, zone: modifiedZone, ...extra }
    };
  }

  if (op.action === "delete") {
    let extra: Record<string, unknown> = {};
    if (op.zoneKind === "pour" || op.zoneKind === "fill") {
      const res = await deleteNativeZone(eda, op.zoneKind, op.zoneId);
      extra = { kind: op.zoneKind, method: res.method, orphanPouredRemoved: res.orphanPouredRemoved };
    } else if (eda.pcb_PrimitiveCopperArea?.delete) {
      await eda.pcb_PrimitiveCopperArea.delete([op.zoneId]);
    } else {
      ensureApi("pcb_PrimitivePour", "delete", eda);
    }

    const { zones } = await fetchPcbCopperZones(eda, { primitiveId: op.zoneId, limit: 1 });
    if (zones.length > 0) {
      throw apiError("readback_failed", `Copper zone '${op.zoneId}' still exists after delete operation.`);
    }
    return {
      executed: true,
      readback: { action: "deleteCopperZone", primitiveId: op.zoneId, deleted: true, ...extra }
    };
  }

  if (op.action === "rebuild") {
    const native = await rebuildNativeCopper(eda, { zoneId: op.zoneId, layer: op.layer });
    let method: string;
    if (native) {
      method = native.method;
    } else if (eda.pcb_Document?.rebuildAllCopperArea) {
      await eda.pcb_Document.rebuildAllCopperArea();
      method = "pcb_Document.rebuildAllCopperArea";
    } else if (eda.pcb_Document?.rebuildCopperArea) {
      await eda.pcb_Document.rebuildCopperArea(op.zoneId);
      method = "pcb_Document.rebuildCopperArea";
    } else if (eda.pcb_PrimitiveCopperArea?.rebuildAll) {
      await eda.pcb_PrimitiveCopperArea.rebuildAll();
      method = "pcb_PrimitiveCopperArea.rebuildAll";
    } else if (eda.pcb_PrimitiveCopperArea?.rebuild && op.zoneId) {
      await eda.pcb_PrimitiveCopperArea.rebuild(op.zoneId);
      method = "pcb_PrimitiveCopperArea.rebuild";
    } else if (eda.pcb_Document?.rebuildCopper) {
      await eda.pcb_Document.rebuildCopper();
      method = "pcb_Document.rebuildCopper";
    } else {
      ensureApi("pcb_PrimitivePour", "rebuildAllCopperRegions", eda);
      method = "none";
    }

    const warnings: string[] = [];
    if ((op.planeZoneId || op.layer !== undefined) && native && !native.includesPlanes) {
      warnings.push(
        `${native.method} does not refill plane copper in this EasyEDA version; refill the plane zones by hand in EasyEDA.`
      );
    }
    const { total, zones } = await fetchPcbCopperZones(eda, { limit: 100 });
    return {
      executed: true,
      readback: {
        action: "rebuildCopper",
        rebuilt: true,
        zoneId: op.zoneId ?? op.planeZoneId ?? "all",
        ...(op.planeZoneId ? { planeZoneId: op.planeZoneId } : {}),
        ...(op.layer !== undefined ? { layer: op.layer } : {}),
        method,
        ...(native
          ? {
              pouredCount: native.pouredCount,
              planePouredCount: native.planePouredCount,
              includesPlanes: native.includesPlanes,
              poured: native.poured
            }
          : {}),
        ...(warnings.length ? { warnings } : {}),
        totalZones: total,
        zones: zones.map((z) => ({ primitiveId: z.primitiveId, kind: z.kind, net: z.net, isPoured: z.isPoured }))
      }
    };
  }

  throw apiError("invalid_parameters", "Unsupported copper zone operation.");
}
