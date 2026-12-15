import {
  apiError,
  ensureApi,
  isRecord,
  numeric,
  optionalCall,
  sanitize,
  simplifyPrimitive,
  stringOrUndefined,
  toArray
} from "../helpers.js";
import { assertDocumentTargetMatch, extractDocumentIdentity } from "../identity.js";
import { getBoardOutlineSummary } from "../mutation/pcbOutlineMutations.js";
import { COORDINATE_NOTE } from "../mutation/pcbCopperPour.js";
import {
  fetchPcbCopperZones,
  fetchPcbKeepouts,
  preparePcbCopperKeepoutMutation
} from "../mutation/pcbCopperKeepoutMutations.js";
import {
  fetchPcbNetClasses,
  fetchPcbDifferentialPairs,
  fetchPcbLengthGroups,
  preparePcbNetConstraintMutation
} from "../mutation/pcbNetConstraintMutations.js";
import { preparePcbExternalImportMutation } from "../mutation/pcbExternalImportMutations.js";
import { fetchPcbTracks, fetchPcbVias, preparePcbTrackViaMutation } from "../mutation/pcbTrackViaMutations.js";
import {
  generatePcbAirwiresReport,
  generatePcbPlacementReport,
  generatePcbNetReport
} from "../reporting/pcbBoardReports.js";
import { inspectPcb3d, fetchPcb3dView } from "../reporting/pcb3dInspection.js";
import type { EasyEdaApi, RpcHandler } from "../types.js";
import {
  filterAndLimitViolations,
  drcRecordLayerIds,
  flattenDrcTree,
  normalizeDrcViolation,
  previewDrcRaw,
  summarizeDrcViolations,
  type EditorDrcComparison
} from "./pcbDrcNormalizer.js";

function getProp(obj: any, getterName: string, propNames: string[]): any {
  if (!obj || typeof obj !== "object") return undefined;
  if (typeof obj[getterName] === "function") {
    try {
      const val = obj[getterName]();
      if (val !== undefined && val !== null) return val;
    } catch {
      // ignore getter error
    }
  }
  for (const prop of propNames) {
    if (obj[prop] !== undefined && obj[prop] !== null) {
      return obj[prop];
    }
  }
  return undefined;
}

export function normalizePcbPad(pad: any, parentComp?: any, includeRaw = false): Record<string, unknown> {
  const primitiveId = String(getProp(pad, "getState_PrimitiveId", ["primitiveId", "id", "uuid"]) ?? "");
  const padNumber = getProp(pad, "getState_PadNumber", ["padNumber", "number", "name", "pinNumber"]);
  const net = getProp(pad, "getState_Net", ["net", "netName"]);
  const x = numeric(getProp(pad, "getState_X", ["x", "centerX"]));
  const y = numeric(getProp(pad, "getState_Y", ["y", "centerY"]));
  const layer = getProp(pad, "getState_Layer", ["layer", "layerId"]);
  const width = numeric(getProp(pad, "getState_Width", ["width"]));
  const height = numeric(getProp(pad, "getState_Height", ["height"]));
  const holeDiameter = numeric(getProp(pad, "getState_HoleDiameter", ["holeDiameter", "hole", "diameter"]));
  const shape = getProp(pad, "getState_Shape", ["shape", "padShape"]);
  const rotation = numeric(getProp(pad, "getState_Rotation", ["rotation", "angle"])) ?? 0;
  const locked = Boolean(getProp(pad, "getState_PrimitiveLock", ["locked", "primitiveLock"]));

  const layerStr = String(layer ?? "").toLowerCase();
  const isThroughHole =
    (holeDiameter !== undefined && holeDiameter > 0) ||
    layerStr.includes("multi") ||
    layer === 11 ||
    layer === "MultiLayer";

  let side: "top" | "bottom" | "multi" | "unknown" = "unknown";
  if (isThroughHole) {
    side = "multi";
  } else if (layerStr.includes("top") || layer === 1 || layer === "TopLayer") {
    side = "top";
  } else if (layerStr.includes("bot") || layer === 2 || layer === "BottomLayer") {
    side = "bottom";
  }

  const compDesignator = parentComp
    ? getProp(parentComp, "getState_Designator", ["designator", "name", "displayName"])
    : undefined;
  const compId = parentComp
    ? getProp(parentComp, "getState_PrimitiveId", ["primitiveId", "id", "uuid"])
    : getProp(pad, "getState_ParentComponentPrimitiveId", ["parentComponentPrimitiveId", "componentId"]);

  return {
    primitiveId: primitiveId || undefined,
    padNumber: padNumber ? String(padNumber) : undefined,
    net: net ? String(net) : undefined,
    x,
    y,
    layer,
    side,
    shape: shape ? String(shape) : undefined,
    width,
    height,
    holeDiameter,
    rotation,
    isThroughHole,
    componentDesignator: compDesignator ? String(compDesignator) : undefined,
    componentPrimitiveId: compId ? String(compId) : undefined,
    locked,
    ...(includeRaw ? { raw: sanitize(pad) } : {})
  };
}

async function getComponentPads(comp: any, api: () => EasyEdaApi): Promise<unknown[]> {
  if (typeof comp.getAllPins === "function") {
    try {
      const pins = await comp.getAllPins();
      if (Array.isArray(pins)) return pins;
    } catch {
      // fallback
    }
  }
  const eda = api();
  const compId = getProp(comp, "getState_PrimitiveId", ["primitiveId", "id", "uuid"]);
  if (compId && eda.pcb_PrimitiveComponent?.getAllPinsByPrimitiveId) {
    try {
      const pins = await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(compId);
      if (Array.isArray(pins)) return pins;
    } catch {
      // fallback
    }
  }
  return toArray(comp.pins ?? comp.pads ?? []);
}

export async function getPcbComponents(api: () => EasyEdaApi): Promise<unknown[]> {
  ensureApi("pcb_PrimitiveComponent", "getAll", api());
  return toArray(await api().pcb_PrimitiveComponent.getAll());
}

export async function getPcbNetNames(api: () => EasyEdaApi): Promise<unknown[]> {
  const eda = api();
  ensureApi("pcb_Net", "getAllNetsName", eda);
  if (eda.pcb_Net.getAllNetsName) {
    return toArray(await eda.pcb_Net.getAllNetsName());
  }
  return toArray(await eda.pcb_Net.getAllNetName());
}

/** `IPCB_DrcResult` from `pcb_Drc.getDrcResult()` (EasyEDA 4.1.93+). */
interface NativeDrcResult {
  state: string;
  totalCount: number;
  failedItems: number;
  violations: unknown[];
  checkedAt?: number;
  groups?: unknown;
}

/**
 * Reads the stored result of the DRC run that started at `startedAt` without re-running DRC.
 * Returns `undefined` when the API is missing, no run is recorded, or the stored result predates this run.
 */
async function readNativeDrcResult(
  drcApi: Record<string, any>,
  startedAt: number
): Promise<NativeDrcResult | undefined> {
  if (typeof drcApi.getDrcResult !== "function") return undefined;
  const result = await optionalCall(() => drcApi.getDrcResult());
  if (!isRecord(result)) return undefined;
  const state = stringOrUndefined(result.state);
  if (!state || state === "notChecked" || state === "checking") return undefined;
  const rawCheckedAt = numeric(result.checkedAt);
  // Seconds or milliseconds; allow a little clock skew between the call and EasyEDA's timestamp.
  const checkedAtMs = rawCheckedAt === undefined ? undefined : rawCheckedAt < 1e12 ? rawCheckedAt * 1000 : rawCheckedAt;
  if (checkedAtMs !== undefined && checkedAtMs < startedAt - 2000) return undefined;
  const violations = Array.isArray(result.violations) ? result.violations : [];
  return {
    state,
    totalCount: numeric(result.totalCount) ?? violations.length,
    failedItems: numeric(result.failedItems) ?? 0,
    violations,
    checkedAt: rawCheckedAt,
    groups: Array.isArray(result.groups) ? sanitize(result.groups) : undefined
  };
}

/** Violations per DRC panel group path, e.g. `{ group: "Connection Error > CGND", count: 4 }`. */
function countDrcGroups(violations: Array<{ group?: string[] }>): Array<{ group: string; count: number }> {
  const counts = new Map<string, number>();
  for (const violation of violations) {
    const key = violation.group?.length ? violation.group.join(" > ") : "(top level)";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return Array.from(counts, ([group, count]) => ({ group, count }));
}

/** Board layer names by `EPCB_LayerId` (inner layers may be renamed, e.g. "PWR"). */
async function readLayerNames(eda: EasyEdaApi): Promise<Map<number, string>> {
  const names = new Map<number, string>();
  const layers = toArray(await optionalCall(() => eda.pcb_Layer?.getAllLayers?.()));
  for (const layer of layers) {
    if (!isRecord(layer)) continue;
    const id = numeric((layer as any).id ?? (layer as any).layerId);
    const name = stringOrUndefined((layer as any).name ?? (layer as any).layerName);
    if (id !== undefined && name) names.set(id, name);
  }
  return names;
}

export function createPcbHandlers(api: () => EasyEdaApi): Record<string, RpcHandler> {
  async function runDrc(params: Record<string, any>): Promise<Record<string, unknown>> {
    const eda = api();
    const documentInfo = await optionalCall(() => eda.dmt_SelectControl?.getCurrentDocumentInfo?.());
    const currentTarget = extractDocumentIdentity(documentInfo, undefined, "native_api");

    const expectedTarget = params.expectedTarget ?? params.target;
    if (expectedTarget) {
      assertDocumentTargetMatch(expectedTarget, currentTarget);
    }

    if (
      documentInfo &&
      ![3, "pcb"].includes(documentInfo?.documentType ?? documentInfo?.doctype ?? documentInfo?.type)
    ) {
      throw apiError("wrong_document", "Open a PCB document before running DRC checks.");
    }
    if (
      currentTarget.documentType &&
      currentTarget.documentType !== "pcb" &&
      currentTarget.documentType !== "unknown"
    ) {
      throw apiError("wrong_document", "Open a PCB document before running DRC checks.");
    }

    ensureApi("pcb_Drc", "check", eda);
    const strict = params.strict !== false;
    const compareWithEditor = params.compareWithEditor !== false;
    const limit = typeof params.limit === "number" && params.limit > 0 ? Math.min(params.limit, 500) : 100;
    const executionId = `drc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const executedAt = new Date().toISOString();

    const drcApi = eda.pcb_Drc as Record<string, any>;
    const startedAt = Date.now();
    let rawResult: unknown;
    try {
      // check(strict, userInterface, includeVerboseError): userInterface=false keeps the DRC panel closed;
      // includeVerboseError=true returns the violation records (a grouped tree) instead of a pass/fail boolean.
      rawResult = await drcApi.check(strict, false, true);
    } catch (err) {
      throw apiError("drc_failed", `Native PCB DRC check failed: ${(err as Error)?.message || String(err)}`);
    }
    const durationMs = Date.now() - startedAt;
    // Summary of the run just made (EasyEDA 4.1.93+); never re-runs DRC.
    const nativeResult = await readNativeDrcResult(drcApi, startedAt);

    let rawViolations: unknown[] = [];
    let groupPaths: Array<string[] | undefined> = [];
    let source = "check_verbose";
    let passed = true;
    let nativeReportedErrors = 0;
    let nativeReportedWarnings = 0;

    if (Array.isArray(rawResult)) {
      const leaves = flattenDrcTree(rawResult);
      rawViolations = leaves.map((leaf) => leaf.value);
      groupPaths = leaves.map((leaf) => leaf.path);
      passed = leaves.length === 0;
    } else if (rawResult && typeof rawResult === "object") {
      source = "check_object";
      const rawObj = rawResult as Record<string, any>;
      if (Array.isArray(rawObj.errors)) {
        rawViolations.push(...rawObj.errors);
        nativeReportedErrors = rawObj.errors.length;
      }
      if (Array.isArray(rawObj.warnings)) {
        rawViolations.push(...rawObj.warnings);
        nativeReportedWarnings = rawObj.warnings.length;
      }
      if (Array.isArray(rawObj.violations)) {
        rawViolations = rawObj.violations;
        nativeReportedErrors = rawViolations.length;
      }
      if (typeof rawObj.passed === "boolean") {
        passed = rawObj.passed;
      } else if (typeof rawObj.success === "boolean") {
        passed = rawObj.success;
      } else {
        passed = nativeReportedErrors === 0;
      }
    } else if (typeof rawResult === "boolean") {
      // An EasyEDA build that ignores includeVerboseError returns only pass/fail.
      source = "check_boolean";
      passed = rawResult;
    }

    // Verbose result empty or boolean-only while EasyEDA recorded violations: use the flat records it kept.
    if (rawViolations.length === 0 && nativeResult && nativeResult.violations.length > 0) {
      rawViolations = nativeResult.violations;
      groupPaths = [];
      source = "getDrcResult";
      passed = false;
    }
    if (rawViolations.length === 0 && rawResult === false) {
      nativeReportedErrors = 1;
      rawViolations.push({
        message:
          "Native PCB DRC check failed without detailed violation records (EasyEDA returned only pass/fail). Open the DRC panel in EasyEDA for details.",
        severity: "error",
        rule: "General"
      });
    }

    const layerNames = rawViolations.some((v) => drcRecordLayerIds(v).length > 0)
      ? await readLayerNames(eda)
      : undefined;
    const normalizedViolations = rawViolations.map((v, i) =>
      normalizeDrcViolation(v, i, { group: groupPaths[i], layerNames })
    );
    const summary = summarizeDrcViolations(normalizedViolations);

    const totalErrors = Math.max(summary.errors, nativeReportedErrors);
    const totalWarnings = Math.max(summary.warnings, nativeReportedWarnings);
    if (totalErrors > 0) {
      passed = false;
    }

    const runWarnings: string[] = [];
    let complete: boolean | null = null;
    if (nativeResult) {
      complete = nativeResult.state !== "incomplete" && nativeResult.failedItems === 0;
      if (!complete) {
        passed = false;
        runWarnings.push(
          `EasyEDA reports ${nativeResult.failedItems} DRC rule(s) that failed to check: the result is incomplete and must not be treated as passed.`
        );
      }
      if (nativeResult.totalCount > normalizedViolations.length) {
        runWarnings.push(
          `EasyEDA counts ${nativeResult.totalCount} violation(s) but ${normalizedViolations.length} record(s) were parsed from ${source}.`
        );
      }
    }

    // Optional comparison against editor-side live DRC error list or state
    let editorApiQueried = false;
    let editorErrorCount: number | undefined = undefined;
    let ruleConfigName: string | undefined = undefined;
    let matched: boolean | null = null;
    let editorNote = "Editor live DRC query not available in connected version.";

    if (compareWithEditor) {
      try {
        if (nativeResult) {
          // Official summary of the same run: totalCount counts every violation (errors and warnings).
          editorErrorCount = nativeResult.totalCount;
          editorApiQueried = true;
        } else if (typeof drcApi.getDrcErrors === "function") {
          const list = toArray(await drcApi.getDrcErrors());
          editorErrorCount = list.length;
          editorApiQueried = true;
        } else if (typeof drcApi.getErrors === "function") {
          const list = toArray(await drcApi.getErrors());
          editorErrorCount = list.length;
          editorApiQueried = true;
        } else if (typeof drcApi.getLastResult === "function") {
          const last = await drcApi.getLastResult();
          if (Array.isArray(last)) {
            editorErrorCount = last.length;
            editorApiQueried = true;
          } else if (last && typeof last === "object" && Array.isArray((last as any).errors)) {
            editorErrorCount = (last as any).errors.length;
            editorApiQueried = true;
          }
        }

        const activeConfig = await optionalCall(() => drcApi.getCurrentRuleConfiguration?.());
        if (activeConfig && typeof activeConfig === "object") {
          ruleConfigName = stringOrUndefined((activeConfig as any).name ?? (activeConfig as any).ruleName);
        }
        if (!ruleConfigName) {
          ruleConfigName = stringOrUndefined(await optionalCall(() => drcApi.getCurrentRuleConfigurationName?.()));
        }

        if (editorApiQueried && editorErrorCount !== undefined) {
          const checkCount = nativeResult ? normalizedViolations.length : totalErrors;
          const unit = nativeResult ? "violation(s)" : "error(s)";
          matched = editorErrorCount === checkCount;
          editorNote = matched
            ? `DRC check results match editor live error state (${checkCount} ${unit}).`
            : `Discrepancy: check returned ${checkCount} ${unit} vs editor reported ${editorErrorCount} ${unit}.`;
        }
      } catch {
        // Non-fatal if editor error query is not implemented
      }
    }

    const editorComparison: EditorDrcComparison = {
      editorApiQueried,
      editorErrorCount,
      checkErrorCount: totalErrors,
      matched,
      ruleConfigName,
      note: editorNote
    };

    const { filtered, warnings: filterWarnings } = filterAndLimitViolations(normalizedViolations, {
      severity: params.severity,
      rule: params.rule,
      limit
    });

    return {
      executionId,
      executedAt,
      status: passed ? "passed" : "violations_found",
      passed,
      violationsCount: normalizedViolations.length,
      errorsCount: totalErrors,
      warningsCount: totalWarnings,
      violationsReturned: filtered.length,
      violations: filtered,
      errors: filtered.filter((v) => v.severity === "error").map((v) => v.raw),
      summary,
      editorComparison,
      target: currentTarget,
      capturedAt: currentTarget.capturedAt,
      durationMs,
      strict,
      source,
      complete,
      nativeResult: nativeResult
        ? {
            state: nativeResult.state,
            totalCount: nativeResult.totalCount,
            failedItems: nativeResult.failedItems,
            checkedAt: nativeResult.checkedAt,
            groups: nativeResult.groups
          }
        : undefined,
      notes: [
        "Violation coordinates are in mil, the unit of the other PCB tools (EasyEDA's 10-mil DRC positions are multiplied by 10); distances parsed from DRC text keep the unit shown (evidence.unit).",
        "objects[].id is the id shown in the DRC panel: a primitive id (e.g. e6981) or designator_pin for pads (e.g. TP2_1); objects[].primitiveId is the EasyEDA primitive id when the record lists it."
      ],
      warnings: [...runWarnings, ...filterWarnings],
      // Leaves are complete in violations[].raw; echo the raw result only when nothing could be parsed from it.
      rawResult:
        Array.isArray(rawResult) && rawViolations.length > 0 && source === "check_verbose"
          ? undefined
          : previewDrcRaw(rawResult),
      rawSummary: Array.isArray(rawResult)
        ? {
            topLevelItems: rawResult.length,
            records: normalizedViolations.length,
            groups: countDrcGroups(normalizedViolations)
          }
        : undefined
    };
  }

  async function getPcbLayers(): Promise<Record<string, unknown>> {
    const eda = api();
    ensureApi("pcb_Layer", "getAllLayers", eda);
    const documentInfo = await optionalCall(() => eda.dmt_SelectControl?.getCurrentDocumentInfo?.());
    const rawLayers = toArray(await eda.pcb_Layer.getAllLayers());
    const layers = rawLayers.map((layer: any) => {
      if (!layer || typeof layer !== "object") return layer;
      const typeStr = String(layer.type ?? layer.layerType ?? "").toLowerCase();
      const isSignal = Boolean(
        layer.isSignal ??
        layer.isCopper ??
        (typeStr === "signal" || typeStr === "copper" || layer.type === 1 || layer.type === 2)
      );
      return {
        id: layer.id ?? layer.layerId ?? layer.layerNo,
        name: layer.name ?? layer.layerName,
        type: layer.type ?? layer.layerType,
        color: layer.color,
        visible: layer.visible ?? layer.isVisible,
        isSignal,
        copperThickness: layer.copperThickness ?? layer.thickness
      };
    });
    const copperLayers = layers.filter(
      (l: any) => l && (l.isSignal || ["signal", "copper", "plane"].includes(String(l.type).toLowerCase()))
    );
    return {
      target: extractDocumentIdentity(documentInfo),
      layerCount: layers.length,
      copperLayerCount: copperLayers.length,
      layers: sanitize(layers),
      rawLayers: sanitize(rawLayers)
    };
  }

  async function getRoutingStatus(params: Record<string, any>): Promise<Record<string, unknown>> {
    const eda = api();
    const netNames = await getPcbNetNames(api);
    const names = netNames.map((n) => String(n)).filter(Boolean);
    const includeLengths = Boolean(params.includeNetLengths);
    let netLengths: Record<string, number> | undefined;

    if (includeLengths && eda.pcb_Net?.getNetLength) {
      netLengths = {};
      for (const name of names) {
        const len = await optionalCall(() => eda.pcb_Net.getNetLength(name));
        if (typeof len === "number") {
          netLengths[name] = len;
        }
      }
    }

    let allNetsDetails: any[] = [];
    if (eda.pcb_Net?.getAllNets) {
      allNetsDetails = toArray(await optionalCall(() => eda.pcb_Net.getAllNets()));
    }

    const unroutedNetNames: string[] = [];
    let routedCount = 0;

    if (allNetsDetails.length > 0) {
      for (const net of allNetsDetails) {
        const name = String(net.name ?? net.netName ?? "");
        const isRouted = Boolean(
          net.isRouted === true ||
          (net.unroutedCount === 0 && (net.trackCount > 0 || net.routedCount > 0)) ||
          (netLengths && (netLengths[name] ?? 0) > 0)
        );
        if (isRouted) {
          routedCount++;
        } else if (name) {
          unroutedNetNames.push(name);
        }
      }
    } else if (netLengths) {
      for (const [name, len] of Object.entries(netLengths)) {
        if (len > 0) {
          routedCount++;
        } else {
          unroutedNetNames.push(name);
        }
      }
    } else {
      routedCount = names.length;
    }

    const totalNets = names.length;
    const completionPercent = totalNets > 0 ? Math.round((routedCount / totalNets) * 1000) / 10 : 100;

    const documentInfo = await optionalCall(() => eda.dmt_SelectControl?.getCurrentDocumentInfo?.());
    return {
      target: extractDocumentIdentity(documentInfo),
      totalNets,
      routedNets: routedCount,
      unroutedNets: Math.max(0, totalNets - routedCount),
      completionPercent,
      unroutedNetNames: sanitize(unroutedNetNames),
      netNames: sanitize(names),
      ...(netLengths ? { netLengths } : {})
    };
  }

  async function listPcbComponents(params: Record<string, any>): Promise<Record<string, unknown>> {
    const query = String(params.query ?? "")
      .trim()
      .toLowerCase();
    const layerFilter = String(params.layer ?? "all").toLowerCase();
    const limit = Math.max(1, Math.min(500, Number(params.limit ?? 100)));
    const includeRaw = Boolean(params.includeRaw);
    const includePads = Boolean(params.includePads);
    const includeProperties = Boolean(params.includeProperties);

    const eda = api();
    const documentInfo = await optionalCall(() => eda.dmt_SelectControl?.getCurrentDocumentInfo?.());
    const currentTarget = extractDocumentIdentity(documentInfo, undefined, "native_api");
    const expectedTarget = params.expectedTarget ?? params.target;
    if (expectedTarget) {
      assertDocumentTargetMatch(expectedTarget, currentTarget);
    }

    const rawComponents = await getPcbComponents(api);
    const all = [];
    for (const item of toArray(rawComponents)) {
      const comp = item as Record<string, any>;
      const simplified = simplifyPrimitive(comp);
      const layerId =
        comp?.layer ??
        comp?.layerId ??
        (comp?.layer === 1 ? "TopLayer" : comp?.layer === 2 ? "BottomLayer" : undefined);
      const layerStr = String(layerId ?? "").toLowerCase();
      const side =
        layerStr.includes("top") || layerId === 1
          ? "top"
          : layerStr.includes("bot") || layerId === 2
            ? "bottom"
            : "unknown";
      const rotation = numeric(comp?.rotation ?? comp?.angle ?? 0) ?? 0;
      const locked = Boolean(getProp(comp, "getState_PrimitiveLock", ["locked", "primitiveLock"]));

      let compPads: Record<string, unknown>[] | undefined;
      let padCount: number | undefined;
      if (includePads || comp.pins || comp.pads) {
        const rawPins = await getComponentPads(comp, api);
        padCount = rawPins.length;
        if (includePads) {
          compPads = rawPins.map((pin) => normalizePcbPad(pin, comp, includeRaw));
        }
      }

      let properties: Record<string, unknown> | undefined;
      if (includeProperties) {
        properties = sanitize(comp?.properties ?? comp?.attributes ?? comp?.customProperties) as
          Record<string, unknown> | undefined;
      }

      all.push({
        primitiveId: simplified.primitiveId,
        designator: simplified.designator,
        footprint: simplified.footprint,
        value: simplified.value,
        x: simplified.x,
        y: simplified.y,
        rotation,
        layer: layerId,
        side,
        locked,
        ...(padCount !== undefined ? { padCount } : {}),
        ...(compPads ? { pads: compPads } : {}),
        ...(properties ? { properties } : {}),
        ...(includeRaw ? { raw: item } : {})
      });
    }

    let filtered = all;
    if (layerFilter === "top") {
      filtered = filtered.filter((c) => c.side === "top");
    } else if (layerFilter === "bottom") {
      filtered = filtered.filter((c) => c.side === "bottom");
    }

    if (query) {
      filtered = filtered.filter((c) =>
        [c.designator, c.footprint, c.value, c.primitiveId].some((field) =>
          String(field ?? "")
            .toLowerCase()
            .includes(query)
        )
      );
    }

    const items = filtered.slice(0, limit);
    return {
      target: currentTarget,
      total: all.length,
      count: items.length,
      layerFilter,
      components: items,
      betaApi: true
    };
  }

  async function getPcbPads(params: Record<string, any>): Promise<Record<string, unknown>> {
    const eda = api();
    const documentInfo = await optionalCall(() => eda.dmt_SelectControl?.getCurrentDocumentInfo?.());
    const currentTarget = extractDocumentIdentity(documentInfo, undefined, "native_api");
    const expectedTarget = params.expectedTarget ?? params.target;
    if (expectedTarget) {
      assertDocumentTargetMatch(expectedTarget, currentTarget);
    }

    const componentFilter = params.component ? String(params.component).trim().toLowerCase() : undefined;
    const netFilter = params.net ? String(params.net).trim().toLowerCase() : undefined;
    const layerFilter = String(params.layer ?? "all")
      .trim()
      .toLowerCase();
    const padNumberFilter = params.padNumber ? String(params.padNumber).trim() : undefined;
    const includeComponentPads = params.includeComponentPads !== false;
    const includeStandalonePads = params.includeStandalonePads !== false;
    const limit = Math.max(1, Math.min(1000, Number(params.limit ?? 200)));
    const includeRaw = Boolean(params.includeRaw);

    const pads: Record<string, unknown>[] = [];

    // Collect pads from components
    if (includeComponentPads && eda.pcb_PrimitiveComponent?.getAll) {
      const rawComponents = await getPcbComponents(api);
      for (const comp of toArray(rawComponents)) {
        const compDesignator = String(getProp(comp, "getState_Designator", ["designator", "name"]) ?? "").toLowerCase();
        const compId = String(getProp(comp, "getState_PrimitiveId", ["primitiveId", "id", "uuid"]) ?? "").toLowerCase();

        if (componentFilter && compDesignator !== componentFilter && compId !== componentFilter) {
          continue;
        }

        const rawPins = await getComponentPads(comp, api);
        for (const pin of rawPins) {
          pads.push(normalizePcbPad(pin, comp, includeRaw));
        }
      }
    }

    // Collect standalone pads
    if (includeStandalonePads && !componentFilter && eda.pcb_PrimitivePad?.getAll) {
      const rawStandalone = toArray(await optionalCall(() => eda.pcb_PrimitivePad.getAll()));
      for (const pad of rawStandalone) {
        pads.push(normalizePcbPad(pad, undefined, includeRaw));
      }
    }

    let filtered = pads;
    if (netFilter) {
      filtered = filtered.filter(
        (p) =>
          String(p.net ?? "").toLowerCase() === netFilter ||
          String(p.net ?? "")
            .toLowerCase()
            .includes(netFilter)
      );
    }
    if (layerFilter !== "all") {
      filtered = filtered.filter((p) => p.side === layerFilter || String(p.layer ?? "").toLowerCase() === layerFilter);
    }
    if (padNumberFilter) {
      filtered = filtered.filter((p) => String(p.padNumber ?? "") === padNumberFilter);
    }

    const items = filtered.slice(0, limit);
    return {
      target: currentTarget,
      totalPads: pads.length,
      count: items.length,
      pads: items,
      componentFilter: params.component,
      netFilter: params.net,
      layerFilter,
      padNumberFilter: params.padNumber,
      betaApi: true
    };
  }

  async function highlightNet(params: Record<string, any>): Promise<Record<string, unknown>> {
    const eda = api();
    const net = params.net ? String(params.net).trim() : undefined;
    const clear = Boolean(params.clear) || !net;

    if (clear) {
      if (eda.pcb_Net?.unhighlightAllNets) {
        await eda.pcb_Net.unhighlightAllNets();
      }
      return { cleared: true, message: "Cleared all net highlights." };
    }

    ensureApi("pcb_Net", "highlightNet", eda);
    await eda.pcb_Net.highlightNet(net);
    return {
      highlighted: true,
      net,
      message: `Highlighted net "${net}" on PCB.`
    };
  }

  async function getBoardOutline(params: Record<string, any> = {}): Promise<Record<string, unknown>> {
    return (await getBoardOutlineSummary(api, {
      expectedTarget: params.target,
      includeSegments: params.includeSegments,
      includeRaw: params.includeRaw
    })) as unknown as Record<string, unknown>;
  }

  async function getPcbTracks(params: Record<string, any> = {}): Promise<Record<string, unknown>> {
    const eda = api();
    const documentInfo = await optionalCall(() => eda.dmt_SelectControl?.getCurrentDocumentInfo?.());
    const currentTarget = extractDocumentIdentity(documentInfo, undefined, "native_api");

    const expectedTarget = params.expectedTarget ?? params.target;
    if (expectedTarget) {
      assertDocumentTargetMatch(expectedTarget, currentTarget);
    }
    if (
      currentTarget.documentType &&
      currentTarget.documentType !== "pcb" &&
      currentTarget.documentType !== "unknown"
    ) {
      throw apiError("wrong_document", "Getting PCB tracks requires an active PCB document.");
    }

    const { total, count, tracks } = await fetchPcbTracks(eda, {
      net: params.net,
      layer: params.layer,
      primitiveId: params.primitiveId ?? params.trackId,
      limit: params.limit,
      includeRaw: params.includeRaw
    });

    return {
      target: currentTarget,
      totalTracks: total,
      count,
      tracks
    };
  }

  async function getPcbVias(params: Record<string, any> = {}): Promise<Record<string, unknown>> {
    const eda = api();
    const documentInfo = await optionalCall(() => eda.dmt_SelectControl?.getCurrentDocumentInfo?.());
    const currentTarget = extractDocumentIdentity(documentInfo, undefined, "native_api");

    const expectedTarget = params.expectedTarget ?? params.target;
    if (expectedTarget) {
      assertDocumentTargetMatch(expectedTarget, currentTarget);
    }
    if (
      currentTarget.documentType &&
      currentTarget.documentType !== "pcb" &&
      currentTarget.documentType !== "unknown"
    ) {
      throw apiError("wrong_document", "Getting PCB vias requires an active PCB document.");
    }

    const { total, count, vias } = await fetchPcbVias(eda, {
      net: params.net,
      primitiveId: params.primitiveId ?? params.viaId,
      limit: params.limit,
      includeRaw: params.includeRaw
    });

    return {
      target: currentTarget,
      totalVias: total,
      count,
      vias
    };
  }

  async function getCopperZones(params: Record<string, any> = {}): Promise<Record<string, unknown>> {
    const eda = api();
    const documentInfo = await optionalCall(() => eda.dmt_SelectControl?.getCurrentDocumentInfo?.());
    const currentTarget = extractDocumentIdentity(documentInfo, undefined, "native_api");

    const expectedTarget = params.expectedTarget ?? params.target;
    if (expectedTarget) {
      assertDocumentTargetMatch(expectedTarget, currentTarget);
    }
    if (
      currentTarget.documentType &&
      currentTarget.documentType !== "pcb" &&
      currentTarget.documentType !== "unknown"
    ) {
      throw apiError("wrong_document", "Getting PCB copper zones requires an active PCB document.");
    }

    const { total, count, zones, source } = await fetchPcbCopperZones(eda, {
      net: params.net,
      layer: params.layer,
      primitiveId: params.primitiveId ?? params.zoneId,
      limit: params.limit,
      includeRaw: params.includeRaw
    });

    return {
      target: currentTarget,
      totalZones: total,
      count,
      zones,
      source,
      notes: [
        COORDINATE_NOTE,
        "kind 'pour' = copper pour (pcb_PrimitivePour, refilled by action 'rebuild'); kind 'fill' = static copper fill on a copper layer (pcb_PrimitiveFill).",
        "Pour clearance is not a per-pour property in the EasyEDA Pro API; it comes from the DRC rule set."
      ]
    };
  }

  async function getKeepouts(params: Record<string, any> = {}): Promise<Record<string, unknown>> {
    const eda = api();
    const documentInfo = await optionalCall(() => eda.dmt_SelectControl?.getCurrentDocumentInfo?.());
    const currentTarget = extractDocumentIdentity(documentInfo, undefined, "native_api");

    const expectedTarget = params.expectedTarget ?? params.target;
    if (expectedTarget) {
      assertDocumentTargetMatch(expectedTarget, currentTarget);
    }
    if (
      currentTarget.documentType &&
      currentTarget.documentType !== "pcb" &&
      currentTarget.documentType !== "unknown"
    ) {
      throw apiError("wrong_document", "Getting PCB keepouts requires an active PCB document.");
    }

    const { total, count, keepouts } = await fetchPcbKeepouts(eda, {
      layer: params.layer,
      primitiveId: params.primitiveId ?? params.keepoutId,
      limit: params.limit,
      includeRaw: params.includeRaw
    });

    return {
      target: currentTarget,
      totalKeepouts: total,
      count,
      keepouts
    };
  }

  async function getPcbNetClasses(params: Record<string, any> = {}): Promise<Record<string, unknown>> {
    const eda = api();
    const documentInfo = await optionalCall(() => eda.dmt_SelectControl?.getCurrentDocumentInfo?.());
    const currentTarget = extractDocumentIdentity(documentInfo, undefined, "native_api");

    const expectedTarget = params.expectedTarget ?? params.target;
    if (expectedTarget) {
      assertDocumentTargetMatch(expectedTarget, currentTarget);
    }
    if (
      currentTarget.documentType &&
      currentTarget.documentType !== "pcb" &&
      currentTarget.documentType !== "unknown"
    ) {
      throw apiError("wrong_document", "Getting PCB net classes requires an active PCB document.");
    }

    const { total, classes } = await fetchPcbNetClasses(eda, {
      name: params.name,
      includeRaw: params.includeRaw
    });

    return {
      target: currentTarget,
      totalClasses: total,
      classes
    };
  }

  async function getPcbDifferentialPairs(params: Record<string, any> = {}): Promise<Record<string, unknown>> {
    const eda = api();
    const documentInfo = await optionalCall(() => eda.dmt_SelectControl?.getCurrentDocumentInfo?.());
    const currentTarget = extractDocumentIdentity(documentInfo, undefined, "native_api");

    const expectedTarget = params.expectedTarget ?? params.target;
    if (expectedTarget) {
      assertDocumentTargetMatch(expectedTarget, currentTarget);
    }
    if (
      currentTarget.documentType &&
      currentTarget.documentType !== "pcb" &&
      currentTarget.documentType !== "unknown"
    ) {
      throw apiError("wrong_document", "Getting PCB differential pairs requires an active PCB document.");
    }

    const { total, pairs } = await fetchPcbDifferentialPairs(eda, {
      name: params.name,
      toleranceMm: params.toleranceMm,
      includeRaw: params.includeRaw
    });

    return {
      target: currentTarget,
      totalPairs: total,
      pairs
    };
  }

  async function getPcbLengthGroups(params: Record<string, any> = {}): Promise<Record<string, unknown>> {
    const eda = api();
    const documentInfo = await optionalCall(() => eda.dmt_SelectControl?.getCurrentDocumentInfo?.());
    const currentTarget = extractDocumentIdentity(documentInfo, undefined, "native_api");

    const expectedTarget = params.expectedTarget ?? params.target;
    if (expectedTarget) {
      assertDocumentTargetMatch(expectedTarget, currentTarget);
    }
    if (
      currentTarget.documentType &&
      currentTarget.documentType !== "pcb" &&
      currentTarget.documentType !== "unknown"
    ) {
      throw apiError("wrong_document", "Getting PCB length groups requires an active PCB document.");
    }

    const { total, groups } = await fetchPcbLengthGroups(eda, {
      name: params.name,
      toleranceMm: params.toleranceMm,
      includeRaw: params.includeRaw
    });

    return {
      target: currentTarget,
      totalGroups: total,
      groups
    };
  }

  return {
    runDrc,
    getPcbLayers,
    getRoutingStatus,
    listPcbComponents,
    getPcbPads,
    getPcbPadsTool: getPcbPads,
    highlightNet,
    getBoardOutline,
    getPcbTracks,
    getPcbVias,
    preparePcbTrackVia: (params: Record<string, any>) => preparePcbTrackViaMutation(api, params),
    getCopperZones,
    getKeepouts,
    prepareCopperKeepout: (params: Record<string, any>) => preparePcbCopperKeepoutMutation(api, params),
    getPcbAirwires: (params: Record<string, any>) => generatePcbAirwiresReport(api, params),
    getPcbPlacementReport: (params: Record<string, any>) => generatePcbPlacementReport(api, params),
    getPcbNetReport: (params: Record<string, any>) => generatePcbNetReport(api, params),
    getPcbNetClasses,
    getPcbDifferentialPairs,
    getPcbLengthGroups,
    prepareNetConstraint: (params: Record<string, any>) => preparePcbNetConstraintMutation(api, params),
    getPcb3dInspection: (params: Record<string, any>) => inspectPcb3d(api, params),
    getPcb3dView: (params: Record<string, any>) => fetchPcb3dView(api, params),
    preparePcbExternalImport: (params: Record<string, any>) => preparePcbExternalImportMutation(api, params)
  };
}
