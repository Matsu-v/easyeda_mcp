import { beforeEach, describe, expect, it, vi } from "vitest";
import { createActionHandlers } from "../handlers/actionHandlers.js";
import { DrcRules } from "../drcRules.js";
import { extensionMutations } from "./mutationManager.js";
import { collectDeletion, executeDeletion, parsePrimitiveIds } from "./pcbPrimitiveDeletion.js";
import { preparePcbRoutingMutation } from "./pcbRoutingMutations.js";
import { fetchPcbTracks, fetchPcbVias } from "./pcbTrackViaMutations.js";

type Kind = "lines" | "arcs" | "vias" | "fills";

function prim(id: string, net: string, layer: number, extra: Record<string, unknown> = {}) {
  return {
    getState_PrimitiveId: () => id,
    getState_Net: () => net,
    getState_Layer: () => layer,
    getState_PrimitiveLock: () => false,
    getState_StartX: () => 0,
    getState_StartY: () => 0,
    getState_EndX: () => 100,
    getState_EndY: () => 0,
    getState_LineWidth: () => 10,
    ...extra
  };
}

/**
 * A board whose delete calls behave like EasyEDA Pro 4.1.x: one unknown id makes the whole call do nothing (the
 * canvas throws and the error is swallowed); Line.delete still returns true, Arc.delete returns false, and the via
 * and fill wrappers throw a TypeError reading `.length`.
 */
function fakeBoard() {
  const state: Record<Kind, any[]> = {
    lines: [prim("L1", "U13_NINT", 1), prim("L2", "U13_NINT", 2), prim("L3", "GND", 1)],
    arcs: [
      prim("A1", "U13_NINT", 1, { getState_ArcAngle: () => 90 }),
      prim("ASILK", "", 3, { getState_ArcAngle: () => 90 })
    ],
    vias: [prim("V1", "U13_NINT", 1), prim("V2", "GND", 1)],
    fills: [prim("F1", "GND", 1)]
  };
  const ids = (kind: Kind) => state[kind].map((p) => p.getState_PrimitiveId());
  const deleter = (kind: Kind, onMissing: () => unknown, onOk: unknown) =>
    vi.fn(async (list: string[]) => {
      if (list.some((id) => !ids(kind).includes(id))) return onMissing();
      state[kind] = state[kind].filter((p) => !list.includes(p.getState_PrimitiveId()));
      return onOk;
    });
  const lengthError = () => {
    throw new TypeError("Cannot read properties of undefined (reading 'length')");
  };
  const api = {
    state,
    dmt_SelectControl: { getCurrentDocumentInfo: vi.fn(async () => ({ uuid: "pcb-doc-1", documentType: 3 })) },
    pcb_Net: { getAllNetsName: vi.fn(async () => ["U13_NINT", "GND"]), getAllNets: vi.fn(async () => []) },
    pcb_Document: { clearRouting: vi.fn(async () => true) },
    pcb_PrimitiveLine: { getAll: vi.fn(async () => state.lines), delete: deleter("lines", () => true, true) },
    pcb_PrimitiveArc: { getAll: vi.fn(async () => state.arcs), delete: deleter("arcs", () => false, true) },
    pcb_PrimitiveVia: { getAll: vi.fn(async () => state.vias), delete: deleter("vias", lengthError, true) },
    pcb_PrimitiveFill: { getAll: vi.fn(async () => state.fills), delete: deleter("fills", lengthError, true) }
  };
  return api;
}

async function confirm(api: any, prepared: Record<string, any>) {
  const handlers = createActionHandlers(() => api, new DrcRules(() => api));
  return (await handlers.confirmedAction({
    action: "mutation",
    confirmation: prepared.confirmation,
    params: { mutationId: prepared.mutationId }
  })) as Record<string, any>;
}

describe("PCB primitive deletion (unroute and batch delete)", () => {
  beforeEach(() => {
    extensionMutations.invalidateAll();
  });

  it("prepares an unroute of nets as the nets' tracks, copper arcs and vias", async () => {
    const api = fakeBoard();
    const prepared = (await preparePcbRoutingMutation(() => api as any, {
      action: "unroute",
      nets: ["U13_NINT", "TYPO_NET"]
    })) as Record<string, any>;
    expect(prepared.confirmation).toBe(`CONFIRM pcb:unroute ${prepared.mutationId}`);
    expect(prepared.deletes).toEqual({ lines: 2, arcs: 1, vias: 1, fills: 0 });
    expect(prepared.preview.before).toEqual({ lines: 2, arcs: 1, vias: 1, fills: 0 });
    expect(prepared.preview.impact).toContain(
      "2 tracks, 1 arc track, 1 via (4 primitives) for net(s) U13_NINT, TYPO_NET"
    );
    expect(prepared.byNet).toEqual([{ net: "U13_NINT", count: 4 }]);
    expect(prepared.warnings).toEqual(["No copper found on net(s): TYPO_NET. Check the spelling."]);
    const op = extensionMutations.get(prepared.mutationId).operation as any;
    expect(op.plan).toEqual({ lines: ["L1", "L2"], arcs: ["A1"], vias: ["V1"], fills: [] });
  });

  it("unroutes the nets on confirm by deleting each kind by id, never through clearRouting", async () => {
    const api = fakeBoard();
    const prepared = (await preparePcbRoutingMutation(() => api as any, {
      action: "unroute",
      nets: ["u13_nint"]
    })) as Record<string, any>;
    const confirmed = await confirm(api, prepared);
    expect(confirmed.status).toBe("applied");
    expect(confirmed.after).toMatchObject({
      method: "delete_by_id",
      unrouted: true,
      complete: true,
      deleted: { lines: 2, arcs: 1, vias: 1, fills: 0 },
      remaining: { lines: 0, arcs: 0, vias: 0, fills: 0 }
    });
    expect(api.pcb_Document.clearRouting).not.toHaveBeenCalled();
    expect(api.pcb_PrimitiveLine.delete).toHaveBeenCalledWith(["L1", "L2"]);
    expect(api.pcb_PrimitiveArc.delete).toHaveBeenCalledWith(["A1"]);
    expect(api.pcb_PrimitiveVia.delete).toHaveBeenCalledWith(["V1"]);
    expect(api.state.lines.map((p) => p.getState_PrimitiveId())).toEqual(["L3"]);
    expect(api.state.arcs.map((p) => p.getState_PrimitiveId())).toEqual(["ASILK"]);
  });

  it("batch-deletes a mixed list of track, arc, via and fill ids in one mutation", async () => {
    const api = fakeBoard();
    const prepared = (await preparePcbRoutingMutation(() => api as any, {
      action: "unroute",
      primitiveIds: ["L3", "a1", "V2", "F1"]
    })) as Record<string, any>;
    expect(prepared.deletes).toEqual({ lines: 1, arcs: 1, vias: 1, fills: 1 });
    expect(prepared.preview.impact).toContain("4 listed primitive id(s)");
    const confirmed = await confirm(api, prepared);
    expect(confirmed.after).toMatchObject({ complete: true, deleted: { lines: 1, arcs: 1, vias: 1, fills: 1 } });
    expect(api.state.fills).toHaveLength(0);
  });

  it("refuses unknown ids and nets without copper before anything is prepared", async () => {
    const api = fakeBoard();
    await expect(
      preparePcbRoutingMutation(() => api as any, { action: "unroute", primitiveIds: ["L1", "NOPE", "ASILK"] })
    ).rejects.toMatchObject({ code: "not_found", message: expect.stringMatching(/2 primitive id\(s\).*NOPE, ASILK/) });
    await expect(
      preparePcbRoutingMutation(() => api as any, { action: "unroute", nets: ["NO_SUCH_NET"] })
    ).rejects.toMatchObject({ code: "nothing_to_delete" });
  });

  it("unroutes every track, copper arc and via when no nets or ids are given, and says so", async () => {
    const api = fakeBoard();
    const prepared = (await preparePcbRoutingMutation(() => api as any, { action: "unroute" })) as Record<string, any>;
    expect(prepared.deletes).toEqual({ lines: 3, arcs: 1, vias: 2, fills: 0 });
    expect(prepared.preview.impact).toContain("ALL nets on the board");
  });

  it("refuses the confirm when copper on the nets changed since the preview", async () => {
    const api = fakeBoard();
    const prepared = (await preparePcbRoutingMutation(() => api as any, {
      action: "unroute",
      nets: ["U13_NINT"]
    })) as Record<string, any>;
    api.state.lines.push(prim("L9", "U13_NINT", 1));
    await expect(confirm(api, prepared)).rejects.toMatchObject({ code: "stale_mutation" });
    expect(api.pcb_PrimitiveLine.delete).not.toHaveBeenCalled();
  });

  it("skips ids that are already gone, so one stale id does not block its whole delete call", async () => {
    const api = fakeBoard();
    const { plan } = await collectDeletion(api as any, { primitiveIds: ["L1", "L2", "V1", "V2"] });
    api.state.lines = api.state.lines.filter((p) => p.getState_PrimitiveId() !== "L2");
    const result = await executeDeletion(api as any, plan);
    expect(result).toMatchObject({ complete: true, alreadyGone: 1, deleted: { lines: 1, vias: 2 } });
    expect(api.pcb_PrimitiveLine.delete).toHaveBeenCalledWith(["L1"]);
  });

  it("reports readback_failed when EasyEDA deleted nothing although Line.delete returned true", async () => {
    const api = fakeBoard();
    const { plan } = await collectDeletion(api as any, { primitiveIds: ["L1", "L2"] });
    api.pcb_PrimitiveLine.delete.mockImplementation(async () => true); // e.g. the PCB is not the active tab
    const error = await executeDeletion(api as any, plan).catch((e) => e);
    expect(error).toMatchObject({ code: "readback_failed" });
    expect(error.message).toMatch(/deleted none of the 2 primitives \(2 tracks\)/);
    expect(error.message).toMatch(/not the active tab/);
  });

  it("returns a partial result with the remaining ids when one kind is not deleted", async () => {
    const api = fakeBoard();
    const { plan } = await collectDeletion(api as any, { nets: ["U13_NINT"] });
    api.pcb_PrimitiveVia.delete.mockImplementation(async () => {
      throw new TypeError("Cannot read properties of undefined (reading 'length')");
    });
    const result = await executeDeletion(api as any, plan);
    expect(result).toMatchObject({
      complete: false,
      deleted: { lines: 2, arcs: 1, vias: 0 },
      remaining: { vias: 1 },
      remainingIds: ["V1"]
    });
    expect(result.errors?.[0]).toMatch(/pcb_PrimitiveVia.delete failed for 1 ids: Cannot read properties/);
    expect(result.warnings?.[0]).toMatch(/1 of the primitives are still on the board \(1 via\)/);
  });

  it("deletes large lists in chunks of 200", async () => {
    const api = fakeBoard();
    for (let i = 0; i < 450; i += 1) api.state.lines.push(prim(`N${i}`, "BIG", 1));
    const { plan, counts } = await collectDeletion(api as any, { nets: ["BIG"] });
    expect(counts.lines).toBe(450);
    const result = await executeDeletion(api as any, plan);
    expect(result.complete).toBe(true);
    expect(api.pcb_PrimitiveLine.delete.mock.calls.map((call) => (call[0] as string[]).length)).toEqual([200, 200, 50]);
  });

  it("refuses the direct confirmed 'unroute' action, which only ever called clearRouting", async () => {
    const api = fakeBoard();
    const handlers = createActionHandlers(() => api as any, new DrcRules(() => api as any));
    await expect(
      handlers.confirmedAction({ action: "unroute", confirmation: "I confirm unroute", params: { nets: ["GND"] } })
    ).rejects.toMatchObject({ code: "use_prepared_mutation" });
    expect(api.pcb_Document.clearRouting).not.toHaveBeenCalled();
  });

  it("parses primitiveIds from an array or a comma separated string", () => {
    expect(parsePrimitiveIds(["a", " b ", ""])).toEqual(["a", "b"]);
    expect(parsePrimitiveIds("a, b c")).toEqual(["a", "b", "c"]);
    expect(parsePrimitiveIds([])).toBeUndefined();
  });

  it("pages track and via lists with offset and nextOffset, and lets internal reads take everything", async () => {
    const api = fakeBoard();
    for (let i = 0; i < 600; i += 1) api.state.lines.push(prim(`P${i}`, "BUS", 1));
    const first = await fetchPcbTracks(api as any, { net: "BUS", limit: 500 });
    expect(first).toMatchObject({ count: 600, offset: 0, nextOffset: 500 });
    expect(first.tracks).toHaveLength(500);
    const second = await fetchPcbTracks(api as any, { net: "BUS", limit: 500, offset: first.nextOffset ?? 0 });
    expect(second).toMatchObject({ offset: 500, nextOffset: null });
    expect(second.tracks.map((t) => t.primitiveId)).toEqual(Array.from({ length: 100 }, (_, i) => `P${500 + i}`));
    expect((await fetchPcbTracks(api as any, { all: true })).tracks).toHaveLength(604);
    const vias = await fetchPcbVias(api as any, { limit: 1, offset: 1 });
    expect(vias).toMatchObject({ count: 2, offset: 1, nextOffset: null });
    expect(vias.vias.map((v) => v.primitiveId)).toEqual(["V2"]);
  });
});
