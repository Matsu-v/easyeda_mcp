import { apiError, ensureApi, inferDocumentType, isNumber, normalizeBBox, optionalCall } from "../helpers.js";
import type { EasyEdaApi, RpcHandler } from "../types.js";

/*
 * Region zoom on a PCB, as the installed EasyEDA Pro 4.1.126 code does it
 * (pro-api 0.3.99, pro-ui 4.1.127, pro-pcb 4.1.101):
 *
 * - `pcb_Document.navigateToRegion` only pans: the docs say it does not zoom,
 *   and it draws a crosshair and box that stay on the canvas for 3 seconds.
 * - `dmt_EditorControl.zoomToRegion` on a PCB tab sends `pcbZoomToRegion`, which
 *   publishes `adaptAll` with the box. The PCB `adaptAll` subscriber reads only
 *   `ratio`/`tabId` from its argument and fits the bbox of every item, so the
 *   region is ignored and the whole design is shown. It always returns `true`.
 * - `dmt_EditorControl.zoomTo(x, y, scaleRatio, tabId)` on a PCB tab converts x/y
 *   from mil to canvas units (x 0.1, no Y flip, the same frame as tracks), sets
 *   the camera target and calls `camera.setScale(scaleRatio)` with the raw value:
 *   screen pixels per canvas unit (10 mil), not the percent the docs describe.
 *   An omitted argument becomes NaN. It returns `camera.getBBox2()`, the visible
 *   box, in canvas units (the docs say mil, so the unit is checked per call).
 *
 * So the PCB region fit runs the camera's own fit (`adapt1`) by hand: one zoomTo
 * at a known scale reads the view size, a second one applies the fitting scale.
 */

/** EDMT_EditorDocumentType values that use the PCB canvas camera. */
const PCB_CANVAS_DOCUMENT_TYPES = new Set([3, 4]); // PCB, FOOTPRINT
/** Share of the limiting view dimension the region fills, so its edges stay visible. */
export const REGION_FILL_RATIO = 0.9;
/** Probe scale: 1 screen pixel per canvas unit. Any positive value works. */
const PROBE_SCALE = 1;
/** EasyEDA PCB canvas unit in mil (`rr(mil, "mil", "pixel")` is mil x 0.1). */
const MIL_PER_CANVAS_UNIT = 10;
/** A point or a line still gets a finite zoom. */
const MIN_REGION_SPAN_MIL = 10;
/** The PCB camera's own maxScale (`new xk(1920, 1080)` defaults). */
const MAX_CAMERA_SCALE = 1000;
/** The camera's own floor (`setScale` keeps `Math.max(e, 1e-5)`). */
const MIN_CAMERA_SCALE = 1e-5;

export interface RegionBounds {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface RegionZoomResult {
  /** True when the view was scaled to the region, not only panned. */
  zoomed: boolean;
  /** Pan-only fallback: whether `navigateToRegion` reported success. */
  panned?: boolean;
  /** The EasyEDA call that moved the view. */
  method: "zoomTo" | "zoomToRegion" | "navigateToRegion";
  /** The region as used, ordered: left < right; on a PCB top is the larger Y. */
  region: RegionBounds;
  center: { x: number; y: number };
  documentType?: number;
  tabId?: string;
  /** Raw value passed to `zoomTo`: screen pixels per 10 mil canvas unit. */
  scaleRatio?: number;
  pixelsPerMil?: number;
  fillRatio?: number;
  /** Visible area after the zoom, in mil (PCB frame, top is the larger Y). */
  viewport?: RegionBounds;
  warnings?: string[];
}

function orderedRegion(left: number, right: number, top: number, bottom: number): RegionBounds {
  return {
    left: Math.min(left, right),
    right: Math.max(left, right),
    top: Math.max(top, bottom),
    bottom: Math.min(top, bottom)
  };
}

/** Reads `IDMT_ViewportBounds` (or a raw `{minX, maxX, minY, maxY}` box) from zoomTo. */
function readViewportBounds(value: unknown): RegionBounds | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const box = value as Record<string, unknown>;
  const left = box.left ?? box.minX;
  const right = box.right ?? box.maxX;
  const top = box.top ?? box.maxY;
  const bottom = box.bottom ?? box.minY;
  if (!isNumber(left) || !isNumber(right) || !isNumber(top) || !isNumber(bottom)) {
    return undefined;
  }
  return orderedRegion(left, right, top, bottom);
}

/**
 * Mil per unit of the bounds zoomTo returned. 4.1.101 returns canvas units (10 mil);
 * the docs promise mil. The returned box is centred on the requested point, so the
 * hypothesis whose centre matches wins; a tie (centre at the origin) keeps 10.
 */
function viewportUnitInMil(bounds: RegionBounds, center: { x: number; y: number }): number {
  const cx = (bounds.left + bounds.right) / 2;
  const cy = (bounds.top + bounds.bottom) / 2;
  const canvasError = Math.abs(cx - center.x / MIL_PER_CANVAS_UNIT) + Math.abs(cy - center.y / MIL_PER_CANVAS_UNIT);
  const milError = Math.abs(cx - center.x) + Math.abs(cy - center.y);
  return milError < canvasError ? 1 : MIL_PER_CANVAS_UNIT;
}

function scaleBounds(bounds: RegionBounds, factor: number): RegionBounds {
  return {
    left: bounds.left * factor,
    right: bounds.right * factor,
    top: bounds.top * factor,
    bottom: bounds.bottom * factor
  };
}

async function currentDocument(eda: EasyEdaApi): Promise<{ documentType?: number; tabId?: string }> {
  const info = await optionalCall(() => eda.dmt_SelectControl?.getCurrentDocumentInfo?.());
  if (!info || typeof info !== "object") {
    return {};
  }
  const record = info as Record<string, unknown>;
  return {
    documentType: isNumber(record.documentType) ? record.documentType : undefined,
    tabId: typeof record.tabId === "string" && record.tabId ? record.tabId : undefined
  };
}

async function fitPcbCamera(
  eda: EasyEdaApi,
  region: RegionBounds,
  center: { x: number; y: number },
  tabId: string | undefined,
  warnings: string[]
): Promise<Partial<RegionZoomResult> | undefined> {
  const zoomTo = (x: number, y: number, scale: number) =>
    tabId ? eda.dmt_EditorControl.zoomTo(x, y, scale, tabId) : eda.dmt_EditorControl.zoomTo(x, y, scale);

  const probe = readViewportBounds(await zoomTo(center.x, center.y, PROBE_SCALE));
  if (!probe) {
    warnings.push(
      "dmt_EditorControl.zoomTo returned no viewport (no PCB canvas in focus?), so the view was not zoomed."
    );
    return undefined;
  }
  const unit = viewportUnitInMil(probe, center);
  const visibleWidth = (probe.right - probe.left) * unit;
  const visibleHeight = (probe.top - probe.bottom) * unit;
  if (!(visibleWidth > 0) || !(visibleHeight > 0)) {
    warnings.push("dmt_EditorControl.zoomTo returned an empty viewport, so the view was not zoomed.");
    return undefined;
  }

  const spanX = Math.max(region.right - region.left, MIN_REGION_SPAN_MIL);
  const spanY = Math.max(region.top - region.bottom, MIN_REGION_SPAN_MIL);
  const fit = PROBE_SCALE * REGION_FILL_RATIO * Math.min(visibleWidth / spanX, visibleHeight / spanY);
  const scaleRatio = Math.min(Math.max(fit, MIN_CAMERA_SCALE), MAX_CAMERA_SCALE);
  if (scaleRatio !== fit) {
    warnings.push(`The fitting zoom (${fit}) is outside the PCB camera range; ${scaleRatio} was applied.`);
  }

  const applied = readViewportBounds(await zoomTo(center.x, center.y, scaleRatio));
  return {
    zoomed: true,
    method: "zoomTo",
    scaleRatio,
    pixelsPerMil: scaleRatio / MIL_PER_CANVAS_UNIT,
    fillRatio: REGION_FILL_RATIO,
    viewport: applied ? scaleBounds(applied, unit) : undefined
  };
}

/**
 * Fills the view with a region. PCB and footprint tabs (and an unknown tab, the
 * PCB being the usual case) are fitted with the camera through `zoomTo`; other
 * documents (schematic) use `dmt_EditorControl.zoomToRegion`. Coordinates are the
 * document's native units: mil on a PCB, in the same frame as tracks.
 */
export async function zoomToRegion(
  api: () => EasyEdaApi,
  left: number,
  right: number,
  top: number,
  bottom: number
): Promise<RegionZoomResult> {
  const eda = api();
  const region = orderedRegion(left, right, top, bottom);
  const center = { x: (region.left + region.right) / 2, y: (region.top + region.bottom) / 2 };
  const { documentType, tabId } = await currentDocument(eda);
  const warnings: string[] = [];
  const base: RegionZoomResult = { zoomed: false, method: "zoomTo", region, center, documentType, tabId };
  const finish = (result: RegionZoomResult): RegionZoomResult => (warnings.length ? { ...result, warnings } : result);

  const pcbCanvas = documentType === undefined || PCB_CANVAS_DOCUMENT_TYPES.has(documentType);
  if (pcbCanvas && eda.dmt_EditorControl?.zoomTo) {
    if (documentType === undefined) {
      warnings.push("The active document type is unknown; the region was fitted as a PCB (mil).");
    }
    const fitted = await fitPcbCamera(eda, region, center, tabId, warnings);
    if (fitted) {
      return finish({ ...base, ...fitted });
    }
  }

  if (!pcbCanvas && eda.dmt_EditorControl?.zoomToRegion) {
    if ((await eda.dmt_EditorControl.zoomToRegion(left, right, top, bottom)) === false) {
      throw apiError("navigation_failed", "EasyEDA could not zoom to the region.", { region });
    }
    return finish({ ...base, zoomed: true, method: "zoomToRegion" });
  }

  // Pan-only fallback through the active document's own API (a schematic tab has no pcb_Document region).
  if (pcbCanvas && eda.pcb_Document?.navigateToRegion) {
    const panned = await eda.pcb_Document.navigateToRegion(region.left, region.right, region.top, region.bottom);
    warnings.push("Only panned to the region: pcb_Document.navigateToRegion does not zoom.");
    return finish({ ...base, zoomed: false, panned: panned !== false, method: "navigateToRegion" });
  }
  if (!pcbCanvas && eda.sch_Document?.navigateToRegion) {
    const panned = await eda.sch_Document.navigateToRegion(left, right, top, bottom);
    warnings.push("Only panned to the region: sch_Document.navigateToRegion does not zoom.");
    return finish({ ...base, zoomed: false, panned: panned !== false, method: "navigateToRegion" });
  }

  ensureApi("dmt_EditorControl", "zoomTo", eda);
  throw apiError("zoom_failed", "EasyEDA Pro did not zoom to the region.", { region, warnings });
}

export function createNavigationHandlers(
  api: () => EasyEdaApi,
  findComponentFn: (params: Record<string, any>) => Promise<Record<string, unknown>>
): Record<string, RpcHandler> {
  async function navigateComponent(params: Record<string, any>): Promise<Record<string, unknown>> {
    const eda = api();
    const type = inferDocumentType(await eda.dmt_SelectControl?.getCurrentDocumentInfo?.());
    const source =
      type === "pcb" || type === "footprint"
        ? "pcb"
        : type === "schematic" || type === "symbol"
          ? "schematic"
          : undefined;
    const result = await findComponentFn({ query: params.query });
    const first = (result.matches as any[])?.find((match) => !source || match.source === source);
    if (!first) {
      throw apiError("component_not_found", `No component matched "${params.query}".`);
    }

    const primitiveId = first.component.primitiveId ?? first.component.id ?? first.component.uuid;
    if (!primitiveId) {
      return {
        navigated: false,
        reason: "Matched component did not expose a primitive id.",
        match: first,
        betaApi: true
      };
    }

    const primitiveApi = first.source === "pcb" ? eda.pcb_Primitive : eda.sch_Primitive;
    const bbox = await optionalCall(() =>
      primitiveApi?.getPrimitivesBBox ? primitiveApi.getPrimitivesBBox([primitiveId]) : undefined
    );
    const region = normalizeBBox(bbox);
    const zoom = region ? await zoomToRegion(api, region.left, region.right, region.top, region.bottom) : undefined;

    return {
      navigated: Boolean(region),
      primitiveId,
      region,
      ...(zoom ? { zoom } : {}),
      match: first,
      betaApi: true
    };
  }

  async function navigateRegion(params: Record<string, any>): Promise<Record<string, unknown>> {
    const eda = api();
    if (isNumber(params.x) && isNumber(params.y)) {
      if (eda.dmt_EditorControl?.zoomTo) {
        if ((await eda.dmt_EditorControl.zoomTo(params.x, params.y, params.scaleRatio ?? 1)) === false)
          throw apiError("navigation_failed", "EasyEDA could not navigate to the coordinates.");
        return { navigated: true, mode: "zoomTo", x: params.x, y: params.y, betaApi: true };
      }
      const type = inferDocumentType(await eda.dmt_SelectControl?.getCurrentDocumentInfo?.());
      const documentApi = type === "pcb" || type === "footprint" ? "pcb_Document" : "sch_Document";
      if (eda[documentApi]?.navigateToCoordinates) {
        if ((await eda[documentApi].navigateToCoordinates(params.x, params.y)) === false)
          throw apiError("navigation_failed", "EasyEDA could not navigate to the coordinates.");
        return { navigated: true, mode: "coordinates", x: params.x, y: params.y };
      }
    }

    for (const key of ["left", "right", "top", "bottom"]) {
      if (!isNumber(params[key])) {
        throw apiError("invalid_region", "Provide either x/y coordinates or left/right/top/bottom region values.");
      }
    }

    const zoom = await zoomToRegion(api, params.left, params.right, params.top, params.bottom);
    return {
      navigated: zoom.zoomed || zoom.panned === true,
      mode: "region",
      zoomed: zoom.zoomed,
      region: {
        left: params.left,
        right: params.right,
        top: params.top,
        bottom: params.bottom
      },
      zoom,
      betaApi: true
    };
  }

  async function zoomBoard(): Promise<Record<string, unknown>> {
    const eda = api();
    ensureApi("pcb_Document", "zoomToBoardOutline", eda);
    await eda.pcb_Document.zoomToBoardOutline();
    return {
      zoomed: true,
      betaApi: true
    };
  }

  return {
    navigateComponent,
    navigateRegion,
    zoomBoard
  };
}
