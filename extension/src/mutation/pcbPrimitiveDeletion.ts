import { apiError, optionalCall, stringOrUndefined, toArray } from "../helpers.js";
import type { EasyEdaApi } from "../types.js";
import { planeRefillAdvice, readState } from "./pcbCopperPour.js";
import { NOT_APPLIED_HINT, fetchPcbTracks, fetchPcbVias } from "./pcbTrackViaMutations.js";

/**
 * Deletes routing copper by primitive id: straight tracks (`pcb_PrimitiveLine`), arc tracks (`pcb_PrimitiveArc`),
 * vias (`pcb_PrimitiveVia`) and fills (`pcb_PrimitiveFill`). Used by unroute (all copper of some nets) and by
 * batch delete (a list of ids).
 *
 * Why by id and not `pcb_Document.clearRouting`: in EasyEDA Pro 4.1.x `clearRouting(type)` takes only "all"
 * (clears every route on the board, and is the default), "net" or "connection" (both act on the current selection);
 * any other value does nothing and still returns true.
 *
 * Every delete call is all-or-nothing on the canvas: one id that is not there makes the canvas throw, EasyEDA
 * swallows that error, and nothing in the call is deleted. `pcb_PrimitiveLine.delete` still returns true, and the
 * via and fill wrappers throw a TypeError reading `.length`. So only ids that exist right now are sent, in chunks,
 * each chunk's error is kept, and the readback alone decides what was deleted.
 */

export type DeletionKind = "lines" | "arcs" | "vias" | "fills";
export const DELETION_KINDS: DeletionKind[] = ["lines", "arcs", "vias", "fills"];
export type DeletionPlan = Record<DeletionKind, string[]>;
export type DeletionCounts = Record<DeletionKind, number>;

const CHUNK_SIZE = 200;
const SAMPLE_SIZE = 20;

const DELETE_API: Record<DeletionKind, string> = {
  lines: "pcb_PrimitiveLine",
  arcs: "pcb_PrimitiveArc",
  vias: "pcb_PrimitiveVia",
  fills: "pcb_PrimitiveFill"
};

const KIND_LABEL: Record<DeletionKind, [string, string]> = {
  lines: ["track", "tracks"],
  arcs: ["arc track", "arc tracks"],
  vias: ["via", "vias"],
  fills: ["fill", "fills"]
};

interface BoardItem {
  id: string;
  kind: DeletionKind;
  net?: string;
  layer?: string | number;
  locked?: boolean;
}

function emptyPlan(): DeletionPlan {
  return { lines: [], arcs: [], vias: [], fills: [] };
}

export function countPlan(plan: DeletionPlan): DeletionCounts {
  return { lines: plan.lines.length, arcs: plan.arcs.length, vias: plan.vias.length, fills: plan.fills.length };
}

function totalOf(counts: DeletionCounts): number {
  return counts.lines + counts.arcs + counts.vias + counts.fills;
}

export function describeCounts(counts: DeletionCounts): string {
  const parts = DELETION_KINDS.filter((kind) => counts[kind] > 0).map(
    (kind) => `${counts[kind]} ${KIND_LABEL[kind][counts[kind] === 1 ? 0 : 1]}`
  );
  return parts.length > 0 ? parts.join(", ") : "nothing";
}

/** Every line, copper arc, via and fill on the active PCB, without any list cap. */
async function readBoardItems(eda: EasyEdaApi, withFills: boolean): Promise<BoardItem[]> {
  const items: BoardItem[] = [];
  const { tracks } = await fetchPcbTracks(eda, { all: true });
  for (const track of tracks) {
    items.push({
      id: track.primitiveId,
      kind: track.shape === "arc" ? "arcs" : "lines",
      net: track.net,
      layer: track.layer,
      locked: track.locked
    });
  }
  const { vias } = await fetchPcbVias(eda, { all: true });
  for (const via of vias) items.push({ id: via.primitiveId, kind: "vias", net: via.net, locked: via.locked });
  if (withFills && eda.pcb_PrimitiveFill?.getAll) {
    const fills = toArray(await optionalCall(() => eda.pcb_PrimitiveFill.getAll()));
    for (const fill of fills) {
      const id = stringOrUndefined(readState(fill, "getState_PrimitiveId"));
      if (!id) continue;
      items.push({
        id,
        kind: "fills",
        net: stringOrUndefined(readState(fill, "getState_Net")),
        layer: (readState(fill, "getState_Layer") as string | number | undefined) ?? undefined,
        locked: Boolean(readState(fill, "getState_PrimitiveLock"))
      });
    }
  }
  return items;
}

export interface DeletionRequest {
  /** Net names: every track, arc track and via on them (not fills). */
  nets?: string[];
  /** Ids of tracks, arc tracks, vias or fills. */
  primitiveIds?: string[];
  /** Neither nets nor ids: every track, arc track and via on the board. */
  allRouting?: boolean;
}

export interface CollectedDeletion {
  plan: DeletionPlan;
  counts: DeletionCounts;
  total: number;
  lockedCount: number;
  netsWithoutCopper: string[];
  byNet: Array<{ net: string; count: number }>;
  sampleIds: string[];
}

/** Resolves a request onto the ids to delete, grouped by delete API. Unknown ids are refused. */
export async function collectDeletion(eda: EasyEdaApi, request: DeletionRequest): Promise<CollectedDeletion> {
  const ids = [...new Set((request.primitiveIds ?? []).map(String).filter(Boolean))];
  const items = await readBoardItems(eda, ids.length > 0);
  const byId = new Map(items.map((item) => [item.id.toLowerCase(), item]));

  const chosen = new Map<string, BoardItem>();
  const unknown: string[] = [];
  for (const id of ids) {
    const item = byId.get(id.toLowerCase());
    if (item) chosen.set(item.id, item);
    else unknown.push(id);
  }
  if (unknown.length > 0) {
    throw apiError(
      "not_found",
      `${unknown.length} primitive id(s) are not a track, arc track, via or fill on the active PCB: ` +
        `${unknown.slice(0, SAMPLE_SIZE).join(", ")}${unknown.length > SAMPLE_SIZE ? ", ..." : ""}. ` +
        "Copper pours and keepouts are deleted with easyeda_prepare_copper_keepout.",
      { unknownIds: unknown.slice(0, 200), unknownCount: unknown.length }
    );
  }

  const nets = [...new Set((request.nets ?? []).map(String).filter(Boolean))];
  const netsWithoutCopper: string[] = [];
  if (nets.length > 0) {
    const routing = items.filter((item) => item.kind !== "fills");
    for (const net of nets) {
      const key = net.toLowerCase();
      const onNet = routing.filter((item) => (item.net ?? "").toLowerCase() === key);
      if (onNet.length === 0) netsWithoutCopper.push(net);
      for (const item of onNet) chosen.set(item.id, item);
    }
  }
  if (request.allRouting && nets.length === 0 && ids.length === 0) {
    for (const item of items) if (item.kind !== "fills") chosen.set(item.id, item);
  }

  const plan = emptyPlan();
  const netCounts = new Map<string, number>();
  let lockedCount = 0;
  for (const item of chosen.values()) {
    plan[item.kind].push(item.id);
    const net = item.net || "(no net)";
    netCounts.set(net, (netCounts.get(net) ?? 0) + 1);
    if (item.locked) lockedCount += 1;
  }
  const counts = countPlan(plan);
  return {
    plan,
    counts,
    total: totalOf(counts),
    lockedCount,
    netsWithoutCopper,
    byNet: [...netCounts.entries()]
      .map(([net, count]) => ({ net, count }))
      .sort((a, b) => b.count - a.count || a.net.localeCompare(b.net)),
    sampleIds: [...chosen.keys()].slice(0, SAMPLE_SIZE)
  };
}

/**
 * The stale check before a confirmed delete: the same counts the preview showed. A request by nets is collected
 * again (new copper on those nets changes it); a request by ids counts the planned ids still on the board.
 */
export async function readDeletionBefore(
  eda: EasyEdaApi,
  request: DeletionRequest,
  plan: DeletionPlan
): Promise<DeletionCounts> {
  if (!request.primitiveIds?.length) return (await collectDeletion(eda, request)).counts;
  const present = await presentIds(eda, plan);
  return countPlan(present);
}

/** The planned ids that are on the board right now. */
async function presentIds(eda: EasyEdaApi, plan: DeletionPlan): Promise<DeletionPlan> {
  const items = await readBoardItems(eda, plan.fills.length > 0);
  const onBoard = new Set(items.map((item) => `${item.kind}:${item.id}`));
  const present = emptyPlan();
  for (const kind of DELETION_KINDS) present[kind] = plan[kind].filter((id) => onBoard.has(`${kind}:${id}`));
  return present;
}

export interface DeletionResult {
  requested: DeletionCounts;
  deleted: DeletionCounts;
  alreadyGone: number;
  remaining: DeletionCounts;
  remainingIds: string[];
  complete: boolean;
  methods: string[];
  errors?: string[];
  warnings?: string[];
}

/** Deletes the planned ids in chunks, then reads the board back. Throws when nothing at all was deleted. */
export async function executeDeletion(eda: EasyEdaApi, plan: DeletionPlan): Promise<DeletionResult> {
  const requested = countPlan(plan);
  const present = await presentIds(eda, plan);
  const alreadyGone = totalOf(requested) - totalOf(countPlan(present));

  const errors: string[] = [];
  const methods: string[] = [];
  for (const kind of DELETION_KINDS) {
    const ids = present[kind];
    if (ids.length === 0) continue;
    const apiName = DELETE_API[kind];
    if (!eda[apiName]?.delete) {
      throw apiError("api_unavailable", `EasyEDA Pro API eda.${apiName}.delete is unavailable in this context.`);
    }
    methods.push(`${apiName}.delete`);
    for (let start = 0; start < ids.length; start += CHUNK_SIZE) {
      const chunk = ids.slice(start, start + CHUNK_SIZE);
      try {
        const reported = await eda[apiName].delete(chunk);
        if (reported === false)
          errors.push(`${apiName}.delete reported that it deleted nothing (${chunk.length} ids).`);
      } catch (error) {
        errors.push(`${apiName}.delete failed for ${chunk.length} ids: ${(error as Error)?.message ?? String(error)}`);
      }
    }
  }

  const left = await presentIds(eda, plan);
  const remaining = countPlan(left);
  const deleted = countPlan(emptyPlan());
  for (const kind of DELETION_KINDS) deleted[kind] = present[kind].length - left[kind].length;
  const remainingIds = DELETION_KINDS.flatMap((kind) => left[kind]);

  if (totalOf(remaining) > 0 && totalOf(deleted) === 0) {
    throw apiError(
      "readback_failed",
      `EasyEDA deleted none of the ${totalOf(countPlan(present))} primitives (${describeCounts(countPlan(present))}). ${NOT_APPLIED_HINT}`,
      { remaining, remainingIds: remainingIds.slice(0, 50), errors }
    );
  }

  const warnings: string[] = [];
  if (totalOf(remaining) > 0) {
    warnings.push(
      `${totalOf(remaining)} of the primitives are still on the board (${describeCounts(remaining)}); see remainingIds. ` +
        "Locked primitives, or ids EasyEDA re-created while deleting, stay behind. List them again and delete what is left."
    );
  }
  if (alreadyGone > 0) warnings.push(`${alreadyGone} planned primitive(s) were already gone before the delete.`);
  if (deleted.vias > 0 || deleted.lines > 0 || deleted.arcs > 0) {
    const advice = await optionalCall(() => planeRefillAdvice(eda));
    if (advice?.warning) warnings.push(advice.warning);
  }

  return {
    requested,
    deleted,
    alreadyGone,
    remaining,
    remainingIds: remainingIds.slice(0, 200),
    complete: totalOf(remaining) === 0,
    methods,
    ...(errors.length > 0 ? { errors } : {}),
    ...(warnings.length > 0 ? { warnings } : {})
  };
}

/** Normalizes `primitiveIds` from a tool call: an array of strings, or a comma/space separated string. */
export function parsePrimitiveIds(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const list = Array.isArray(raw) ? raw : String(raw).split(/[\s,]+/);
  const ids = list.map((item) => String(item).trim()).filter(Boolean);
  return ids.length > 0 ? ids : undefined;
}
