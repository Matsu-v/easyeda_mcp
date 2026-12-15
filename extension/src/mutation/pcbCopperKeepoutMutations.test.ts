import { beforeEach, describe, expect, it, vi } from "vitest";
import { createActionHandlers } from "../handlers/actionHandlers.js";
import { extensionMutations } from "./mutationManager.js";
import {
  executePcbCopperKeepoutMutation,
  fetchPcbCopperZones,
  fetchPcbKeepouts,
  normalizeCopperZone,
  normalizeKeepout,
  preparePcbCopperKeepoutMutation
} from "./pcbCopperKeepoutMutations.js";

describe("pcbCopperKeepoutMutations", () => {
  beforeEach(() => {
    extensionMutations.invalidateAll();
  });

  const pcbDocInfo = {
    uuid: "pcb-doc-1",
    documentType: 3,
    parentProjectUuid: "proj-1",
    name: "Board.PcbDoc"
  };

  const mockZone1 = {
    getState_PrimitiveId: () => "zone-1",
    getState_Net: () => "GND",
    getState_Layer: () => 1,
    getState_Clearance: () => 0.254,
    getState_FillStyle: () => "solid",
    getState_IsPoured: () => true,
    getState_Points: () => [
      { x: 0, y: 0 },
      { x: 50, y: 0 },
      { x: 50, y: 40 },
      { x: 0, y: 40 }
    ],
    getState_PrimitiveLock: () => false
  };

  const mockZone2 = {
    getState_PrimitiveId: () => "zone-2",
    getState_Net: () => "VCC_3V3",
    getState_Layer: () => 2,
    getState_Clearance: () => 0.3,
    getState_FillStyle: () => "grid",
    getState_IsPoured: () => false,
    getState_Points: () => [
      { x: 10, y: 10 },
      { x: 30, y: 10 },
      { x: 30, y: 30 },
      { x: 10, y: 30 }
    ],
    getState_PrimitiveLock: () => false
  };

  const mockKeepout1 = {
    getState_PrimitiveId: () => "keepout-1",
    getState_Layer: () => "AllLayers",
    getState_KeepoutType: () => "all",
    getState_Points: () => [
      { x: 5, y: 5 },
      { x: 15, y: 5 },
      { x: 15, y: 15 },
      { x: 5, y: 15 }
    ],
    getState_PrimitiveLock: () => false
  };

  function createMockApi(zones: any[] = [mockZone1, mockZone2], keepouts: any[] = [mockKeepout1]) {
    return {
      dmt_SelectControl: {
        getCurrentDocumentInfo: vi.fn(async () => pcbDocInfo)
      },
      pcb_PrimitiveCopperArea: {
        getAll: vi.fn(async () => zones),
        create: vi.fn(async (params) => ({
          getState_PrimitiveId: () => "zone-created-1",
          ...params
        })),
        modify: vi.fn(async () => true),
        delete: vi.fn(async () => true),
        rebuildAll: vi.fn(async () => true)
      },
      pcb_PrimitiveKeepout: {
        getAll: vi.fn(async () => keepouts),
        create: vi.fn(async (params) => ({
          getState_PrimitiveId: () => "keepout-created-1",
          ...params
        })),
        modify: vi.fn(async () => true),
        delete: vi.fn(async () => true)
      },
      pcb_Document: {
        rebuildAllCopperArea: vi.fn(async () => true),
        rebuildCopperArea: vi.fn(async () => true)
      }
    };
  }

  describe("normalization", () => {
    it("normalizes copper zone and calculates bounds and vertex count", () => {
      const normalized = normalizeCopperZone(mockZone1);
      expect(normalized).toBeDefined();
      expect(normalized?.primitiveId).toBe("zone-1");
      expect(normalized?.net).toBe("GND");
      expect(normalized?.layer).toBe(1);
      expect(normalized?.clearance).toBe(0.254);
      expect(normalized?.fillType).toBe("solid");
      expect(normalized?.isPoured).toBe(true);
      expect(normalized?.vertexCount).toBe(4);
      expect(normalized?.bounds).toEqual({
        minX: 0,
        minY: 0,
        maxX: 50,
        maxY: 40,
        width: 50,
        height: 40
      });
    });

    it("normalizes keepout area and calculates bounds", () => {
      const normalized = normalizeKeepout(mockKeepout1);
      expect(normalized).toBeDefined();
      expect(normalized?.primitiveId).toBe("keepout-1");
      expect(normalized?.layer).toBe("AllLayers");
      expect(normalized?.keepoutType).toBe("all");
      expect(normalized?.vertexCount).toBe(4);
      expect(normalized?.bounds).toEqual({
        minX: 5,
        minY: 5,
        maxX: 15,
        maxY: 15,
        width: 10,
        height: 10
      });
    });
  });

  describe("fetching", () => {
    it("fetches copper zones with net and layer filter", async () => {
      const api = createMockApi();
      const res = await fetchPcbCopperZones(api as any, { net: "GND" });
      expect(res.total).toBe(2);
      expect(res.count).toBe(1);
      expect(res.zones[0].net).toBe("GND");
      expect(res.zones[0].primitiveId).toBe("zone-1");
    });

    it("fetches keepouts with layer filter", async () => {
      const api = createMockApi();
      const res = await fetchPcbKeepouts(api as any, { layer: "AllLayers" });
      expect(res.total).toBe(1);
      expect(res.count).toBe(1);
      expect(res.keepouts[0].primitiveId).toBe("keepout-1");
    });
  });

  describe("preparation", () => {
    it("prepares copper zone creation mutation", async () => {
      const api = createMockApi();
      const res = await preparePcbCopperKeepoutMutation(() => api as any, {
        entity: "copperZone",
        action: "create",
        net: "GND",
        layer: 1,
        points: [
          { x: 0, y: 0 },
          { x: 100, y: 0 },
          { x: 100, y: 50 },
          { x: 0, y: 50 }
        ]
      });

      expect(res.mutationId).toBeDefined();
      expect(res.confirmation).toContain("CONFIRM pcb:createCopperZone");
      expect(res.preview).toBeDefined();
    });

    it("prepares copper zone creation using rectangular shortcut (x, y, width, height)", async () => {
      const api = createMockApi();
      const res = await preparePcbCopperKeepoutMutation(() => api as any, {
        entity: "copperZone",
        action: "create",
        net: "PWR_5V",
        layer: 2,
        x: 10,
        y: 10,
        width: 40,
        height: 20
      });

      expect(res.mutationId).toBeDefined();
      expect(res.confirmation).toContain("CONFIRM pcb:createCopperZone");
    });

    it("prepares copper zone rebuild mutation", async () => {
      const api = createMockApi();
      const res = await preparePcbCopperKeepoutMutation(() => api as any, {
        entity: "copperZone",
        action: "rebuild"
      });

      expect(res.mutationId).toBeDefined();
      expect(res.confirmation).toContain("CONFIRM pcb:rebuildCopper");
    });

    it("prepares keepout creation mutation", async () => {
      const api = createMockApi();
      const res = await preparePcbCopperKeepoutMutation(() => api as any, {
        entity: "keepout",
        action: "create",
        layer: 1,
        keepoutType: "track",
        points: [
          { x: 0, y: 0 },
          { x: 20, y: 0 },
          { x: 20, y: 20 },
          { x: 0, y: 20 }
        ]
      });

      expect(res.mutationId).toBeDefined();
      expect(res.confirmation).toContain("CONFIRM pcb:createKeepout");
    });
  });

  describe("execution and readback", () => {
    it("executes copper zone creation and verifies readback", async () => {
      const createdZone = {
        getState_PrimitiveId: () => "zone-created-1",
        getState_Net: () => "GND",
        getState_Layer: () => 1,
        getState_Clearance: () => 0.254,
        getState_FillStyle: () => "solid",
        getState_IsPoured: () => true,
        getState_Points: () => [
          { x: 0, y: 0 },
          { x: 30, y: 0 },
          { x: 30, y: 30 },
          { x: 0, y: 30 }
        ]
      };
      const api = createMockApi([createdZone]);

      const res = await executePcbCopperKeepoutMutation(() => api as any, {
        entity: "copperZone",
        action: "create",
        net: "GND",
        layer: 1,
        points: [
          { x: 0, y: 0 },
          { x: 30, y: 0 },
          { x: 30, y: 30 },
          { x: 0, y: 30 }
        ]
      });

      expect(res.executed).toBe(true);
      expect(res.readback.primitiveId).toBe("zone-created-1");
      expect(api.pcb_PrimitiveCopperArea.create).toHaveBeenCalled();
    });

    it("executes copper rebuild across PCB", async () => {
      const api = createMockApi();

      const res = await executePcbCopperKeepoutMutation(() => api as any, {
        entity: "copperZone",
        action: "rebuild"
      });

      expect(res.executed).toBe(true);
      expect(res.readback.rebuilt).toBe(true);
      expect(api.pcb_Document.rebuildAllCopperArea).toHaveBeenCalled();
    });

    it("executes keepout creation and verifies readback", async () => {
      const createdKeepout = {
        getState_PrimitiveId: () => "keepout-created-1",
        getState_Layer: () => "AllLayers",
        getState_KeepoutType: () => "all",
        getState_Points: () => [
          { x: 0, y: 0 },
          { x: 10, y: 0 },
          { x: 10, y: 10 },
          { x: 0, y: 10 }
        ]
      };
      const api = createMockApi([], [createdKeepout]);

      const res = await executePcbCopperKeepoutMutation(() => api as any, {
        entity: "keepout",
        action: "create",
        layer: "AllLayers",
        points: [
          { x: 0, y: 0 },
          { x: 10, y: 0 },
          { x: 10, y: 10 },
          { x: 0, y: 10 }
        ]
      });

      expect(res.executed).toBe(true);
      expect(res.readback.primitiveId).toBe("keepout-created-1");
      expect(api.pcb_PrimitiveKeepout.create).toHaveBeenCalled();
    });
  });

  describe("native EasyEDA Pro pour API (pcb_PrimitivePour / pcb_PrimitiveFill / pcb_MathPolygon)", () => {
    class FakePolygon {
      constructor(private readonly source: Array<string | number>) {}
      getSource() {
        return this.source;
      }
    }

    function makePour(
      id: string,
      net: string,
      layer: number,
      source: Array<string | number>,
      extra: { fill?: string; name?: string; priority?: number } = {}
    ) {
      return {
        getState_PrimitiveId: () => id,
        getState_PrimitiveType: () => "Pour",
        getState_Net: () => net,
        getState_Layer: () => layer,
        getState_ComplexPolygon: () => new FakePolygon(source),
        getState_PourFillMethod: () => extra.fill ?? "solid",
        getState_PreserveSilos: () => false,
        getState_PourName: () => extra.name ?? "",
        getState_PourPriority: () => extra.priority ?? 0,
        getState_LineWidth: () => 10,
        getState_PrimitiveLock: () => false,
        rebuildCopperRegion: vi.fn(async () => makePoured(`poured-${id}`, id, layer))
      };
    }

    function makeFill(id: string, net: string | undefined, layer: number, source: Array<string | number>) {
      return {
        getState_PrimitiveId: () => id,
        getState_PrimitiveType: () => "Fill",
        getState_Net: () => net,
        getState_Layer: () => layer,
        getState_ComplexPolygon: () => new FakePolygon(source),
        getState_FillMode: () => 0,
        getState_LineWidth: () => 0,
        getState_PrimitiveLock: () => false
      };
    }

    function makePoured(id: string, pourId: string, layer: number) {
      return {
        getState_PrimitiveId: () => id,
        getState_PourPrimitiveId: () => pourId,
        getState_Layer: () => layer,
        getState_PourFills: () => [{ id: `${id}-f1`, fill: true, lineWidth: 0, path: {} }]
      };
    }

    // Existing GND pour on TopLayer: rectangle (0,0)-(200,100), stored in the track frame (no Y flip).
    const gndSource = [0, 0, "L", 200, 0, 200, 100, 0, 100, 0, 0];

    function createNativeApi() {
      const state = {
        pours: [makePour("pour-gnd", "GND", 1, gndSource), makePour("pour-vin", "VIN", 15, ["R", 0, 0, 40, 50, 0, 0])],
        poured: [makePoured("poured-gnd", "pour-gnd", 1)],
        fills: [
          makeFill("fill-sw", "SW1", 1, [10, 10, "L", 20, 10, 20, 20, 10, 20]),
          makeFill("fill-silk", undefined, 3, [0, 0, "L", 1, 0, 1, 1])
        ]
      };
      let nextId = 1;
      const pourApi = {
        getAll: vi.fn(async () => state.pours),
        get: vi.fn(async (id: string) => state.pours.find((p) => p.getState_PrimitiveId() === id)),
        create: vi.fn(async (net: string, layer: number, polygon: FakePolygon, fill?: string) => {
          const pour = makePour(`pour-new-${nextId++}`, net, layer, polygon.getSource(), { fill });
          state.pours.push(pour);
          return pour;
        }),
        modify: vi.fn(async (id: string, options: Record<string, any>) => {
          const index = state.pours.findIndex((p) => p.getState_PrimitiveId() === id);
          if (index < 0) return undefined;
          const old = state.pours[index];
          const updated = makePour(
            id,
            options.net ?? old.getState_Net(),
            options.layer ?? old.getState_Layer(),
            options.complexPolygon ? options.complexPolygon.getSource() : old.getState_ComplexPolygon().getSource(),
            { fill: options.pourFillMethod ?? old.getState_PourFillMethod(), name: options.pourName }
          );
          state.pours[index] = updated;
          return updated;
        }),
        delete: vi.fn(async (ids: string[]) => {
          state.pours = state.pours.filter((p) => !ids.includes(p.getState_PrimitiveId()));
          return true;
        }),
        rebuildCopperRegions: vi.fn(async (ids?: string[]) => {
          const targets = state.pours.filter((p) => !ids || ids.includes(p.getState_PrimitiveId()));
          const result = targets.map((p) =>
            makePoured(`poured-${p.getState_PrimitiveId()}`, p.getState_PrimitiveId(), 1)
          );
          state.poured.push(...result);
          return result;
        }),
        rebuildAllCopperRegions: vi.fn(async () =>
          state.pours.map((p) => makePoured(`poured-${p.getState_PrimitiveId()}`, p.getState_PrimitiveId(), 1))
        ),
        rebuildCopperRegionsByLayer: vi.fn(async (layer: number) =>
          state.pours
            .filter((p) => p.getState_Layer() === layer)
            .map((p) => makePoured(`poured-${p.getState_PrimitiveId()}`, p.getState_PrimitiveId(), layer))
        )
      };
      const api = {
        state,
        dmt_SelectControl: { getCurrentDocumentInfo: vi.fn(async () => pcbDocInfo) },
        pcb_Net: { getAllNetsName: vi.fn(async () => ["GND", "VIN", "SW1", "VOUT"]) },
        pcb_MathPolygon: {
          createPolygon: vi.fn((source: Array<string | number>) =>
            source.length >= 6 ? new FakePolygon(source) : undefined
          )
        },
        pcb_PrimitivePour: pourApi,
        pcb_PrimitivePoured: {
          getAll: vi.fn(async () => state.poured),
          delete: vi.fn(async (ids: string[]) => {
            state.poured = state.poured.filter((p) => !ids.includes(p.getState_PrimitiveId()));
            return true;
          })
        },
        pcb_PrimitiveFill: {
          getAll: vi.fn(async () => state.fills),
          create: vi.fn(async (layer: number, polygon: FakePolygon, net?: string) => {
            const fill = makeFill(`fill-new-${nextId++}`, net, layer, polygon.getSource());
            state.fills.push(fill);
            return fill;
          }),
          modify: vi.fn(async () => undefined),
          delete: vi.fn(async (ids: string[]) => {
            state.fills = state.fills.filter((f) => !ids.includes(f.getState_PrimitiveId()));
            return true;
          })
        },
        // Present in the real API, but a rule area: copper zones must never be created through it.
        pcb_PrimitiveRegion: { getAll: vi.fn(async () => []), create: vi.fn(async () => undefined) }
      };
      return api;
    }

    async function prepareAndGetOperation(api: any, params: Record<string, unknown>) {
      const res = await preparePcbCopperKeepoutMutation(() => api, params);
      const record = extensionMutations.get(String(res.mutationId));
      return { res, operation: record.operation as any, record };
    }

    const swOutline = [
      { x: 100, y: 200 },
      { x: 300, y: 200 },
      { x: 300, y: 260 },
      { x: 100, y: 260 }
    ];

    it("lists pours and copper-layer fills with Cartesian points and pour state", async () => {
      const api = createNativeApi();
      const res = await fetchPcbCopperZones(api as any);
      expect(res.source).toBe("pcb_PrimitivePour");
      expect(res.total).toBe(3);
      expect(res.zones.map((z) => z.primitiveId)).toEqual(["pour-gnd", "pour-vin", "fill-sw"]);

      const gnd = res.zones[0];
      expect(gnd).toMatchObject({ kind: "pour", net: "GND", layer: 1, layerName: "TopLayer", fillType: "solid" });
      expect(gnd.isPoured).toBe(true);
      expect(gnd.points).toEqual([
        { x: 0, y: 0 },
        { x: 200, y: 0 },
        { x: 200, y: 100 },
        { x: 0, y: 100 }
      ]);
      expect(gnd.bounds).toMatchObject({ width: 200, height: 100 });
      expect(res.zones[1]).toMatchObject({ kind: "pour", layerName: "Inner1", isPoured: false });
      expect(res.zones[1].bounds).toMatchObject({ minY: 0, maxY: 50 });
      expect(res.zones[2]).toMatchObject({ kind: "fill", net: "SW1", fillType: "solid", isPoured: true });
      expect(api.pcb_PrimitiveRegion.getAll).not.toHaveBeenCalled();
    });

    it("filters by layer name", async () => {
      const api = createNativeApi();
      const res = await fetchPcbCopperZones(api as any, { layer: "Inner1" });
      expect(res.zones.map((z) => z.primitiveId)).toEqual(["pour-vin"]);
    });

    it("prepares a pour with resolved layer, closed polygon preview and a clearance warning", async () => {
      const api = createNativeApi();
      const { res, operation } = await prepareAndGetOperation(api, {
        entity: "copperZone",
        action: "create",
        net: "SW1",
        layer: "Inner2",
        points: swOutline,
        fillType: "hatched",
        clearance: 0.3,
        properties: { pourName: "SW_node", pourPriority: 1 }
      });
      expect(res.confirmation).toContain("CONFIRM pcb:createCopperZone");
      expect(res.warnings).toEqual([expect.stringContaining("clearance is not a pour property")]);
      expect((res.preview as any).impact).toContain("Creates a copper pour on Inner2 (layer 16)");
      expect((res.preview as any).requestedAfter.polygonSource).toEqual([
        100,
        200,
        "L",
        300,
        200,
        300,
        260,
        100,
        260,
        100,
        200
      ]);
      expect(operation).toMatchObject({
        kind: "pour",
        net: "SW1",
        layer: 16,
        pourFillMethod: "90grid",
        options: { pourName: "SW_node", pourPriority: 1, rebuild: true }
      });
    });

    it("rejects a pour without net, with an unknown net, or on a non-copper layer", async () => {
      const api = createNativeApi();
      const base = { entity: "copperZone", action: "create", points: swOutline };
      await expect(preparePcbCopperKeepoutMutation(() => api as any, base)).rejects.toThrow(/requires 'net'/);
      await expect(preparePcbCopperKeepoutMutation(() => api as any, { ...base, net: "gnd" })).rejects.toThrow(
        /Did you mean 'GND'/
      );
      await expect(preparePcbCopperKeepoutMutation(() => api as any, { ...base, net: "PGND" })).rejects.toThrow(
        /does not exist/
      );
      await expect(
        preparePcbCopperKeepoutMutation(() => api as any, { ...base, net: "GND", layer: "TopSilkscreen" })
      ).rejects.toThrow(/not a copper layer/);
    });

    it("creates the pour through pcb_PrimitivePour.create, refills it and reads it back", async () => {
      const api = createNativeApi();
      const { operation } = await prepareAndGetOperation(api, {
        entity: "copperZone",
        action: "create",
        net: "SW1",
        layer: 1,
        points: swOutline,
        fillType: "solid",
        properties: { pourName: "SW_node" }
      });
      const res = await executePcbCopperKeepoutMutation(() => api as any, operation);

      expect(api.pcb_MathPolygon.createPolygon).toHaveBeenCalledWith([
        100,
        200,
        "L",
        300,
        200,
        300,
        260,
        100,
        260,
        100,
        200
      ]);
      const args = api.pcb_PrimitivePour.create.mock.calls[0] as unknown[];
      expect(args[0]).toBe("SW1");
      expect(args[1]).toBe(1);
      expect(args[2]).toBeInstanceOf(FakePolygon);
      expect(args[3]).toBe("solid");
      expect(args[5]).toBe("SW_node");
      expect(api.pcb_PrimitiveRegion.create).not.toHaveBeenCalled();
      expect(api.pcb_PrimitivePour.rebuildCopperRegions).toHaveBeenCalledWith(["pour-new-1"]);

      expect(res.executed).toBe(true);
      expect(res.readback).toMatchObject({
        action: "createCopperZone",
        primitiveId: "pour-new-1",
        kind: "pour",
        method: "pcb_PrimitivePour.create",
        rebuild: { attempted: true, ok: true, method: "pcb_PrimitivePour.rebuildCopperRegions", pouredCount: 1 }
      });
      const zone = res.readback.zone as any;
      expect(zone.points).toEqual(swOutline);
      expect(zone.isPoured).toBe(true);
    });

    it("keeps a created pour when the refill fails", async () => {
      const api = createNativeApi();
      api.pcb_PrimitivePour.rebuildCopperRegions.mockRejectedValueOnce(new Error("INTERNAL_ERROR"));
      const { operation } = await prepareAndGetOperation(api, {
        entity: "copperZone",
        action: "create",
        net: "VOUT",
        points: swOutline
      });
      const res = await executePcbCopperKeepoutMutation(() => api as any, operation);
      expect(res.executed).toBe(true);
      expect(res.readback.rebuild).toMatchObject({ attempted: true, ok: false });
      expect(String((res.readback.rebuild as any).error)).toContain("INTERNAL_ERROR");
    });

    it("skips the refill when properties.rebuild is false", async () => {
      const api = createNativeApi();
      const { operation } = await prepareAndGetOperation(api, {
        entity: "copperZone",
        action: "create",
        net: "VOUT",
        points: swOutline,
        properties: { rebuild: false }
      });
      const res = await executePcbCopperKeepoutMutation(() => api as any, operation);
      expect(api.pcb_PrimitivePour.rebuildCopperRegions).not.toHaveBeenCalled();
      expect(res.readback.rebuild).toBeUndefined();
    });

    it("falls back to IPCB_PrimitivePour.rebuildCopperRegion when rebuildCopperRegions is missing", async () => {
      const api = createNativeApi();
      delete (api.pcb_PrimitivePour as any).rebuildCopperRegions;
      const { operation } = await prepareAndGetOperation(api, {
        entity: "copperZone",
        action: "create",
        net: "VOUT",
        points: swOutline
      });
      const res = await executePcbCopperKeepoutMutation(() => api as any, operation);
      expect(res.readback.rebuild).toMatchObject({ ok: true, method: "IPCB_PrimitivePour.rebuildCopperRegion" });
    });

    it("reports create_failed when EasyEDA returns no pour", async () => {
      const api = createNativeApi();
      api.pcb_PrimitivePour.create.mockResolvedValueOnce(undefined as any);
      const { operation } = await prepareAndGetOperation(api, {
        entity: "copperZone",
        action: "create",
        net: "GND",
        points: swOutline
      });
      await expect(executePcbCopperKeepoutMutation(() => api as any, operation)).rejects.toMatchObject({
        code: "create_failed"
      });
    });

    it("explains the swallowed canvas error of pro-api 0.3.99 instead of a bare TypeError", async () => {
      // Live repro: 12V pour on Inner3 (layer 17), 56 vertices. The canvas refused (open outline), EasyEDA's window
      // bridge replied undefined and the API wrapper threw on `undefined.primitiveId`.
      const api = createNativeApi();
      (api as any).pcb_Net.getAllNetsName = vi.fn(async () => ["12V", "GND"]);
      api.pcb_PrimitivePour.create.mockRejectedValueOnce(
        new TypeError("Cannot read properties of undefined (reading 'primitiveId')")
      );
      const { operation } = await prepareAndGetOperation(api, {
        entity: "copperZone",
        action: "create",
        net: "12V",
        layer: 17,
        points: swOutline,
        properties: { pourName: "POUR_12V_IN3" }
      });
      const error = await executePcbCopperKeepoutMutation(() => api as any, operation).catch((e) => e);
      expect(error).toMatchObject({ code: "create_failed" });
      expect(error.message).toMatch(/canvas refused pcb_PrimitivePour\.create/);
      expect(error.message).toMatch(/Inner3 \(layer 17\)/);
      expect(error.message).toMatch(/net '12V'/);
      expect(error.message).toMatch(/developer console/);
      expect(error.details.polygonSource).toEqual([100, 200, "L", 300, 200, 300, 260, 100, 260, 100, 200]);
    });

    it("refuses a layer that is not in the board's layer stack before EasyEDA does", async () => {
      const api = createNativeApi();
      (api as any).pcb_Layer = {
        getAllLayers: vi.fn(async () => [
          { id: 1, name: "TopLayer", type: "SIGNAL", layerStatus: 1 },
          { id: 15, name: "GND", type: "PLANE", layerStatus: 1 },
          { id: 16, name: "Inner2", type: "SIGNAL", layerStatus: 1 },
          { id: 17, name: "Inner3", type: "SIGNAL", layerStatus: 1 },
          { id: 18, name: "GND2", type: "PLANE", layerStatus: 1 },
          { id: 19, name: "Inner5", type: "SIGNAL", layerStatus: 0 },
          { id: 2, name: "BottomLayer", type: "SIGNAL", layerStatus: 1 }
        ])
      };
      const ok = await prepareAndGetOperation(api, {
        entity: "copperZone",
        action: "create",
        net: "VOUT",
        layer: 17,
        points: swOutline
      });
      expect((ok.res.preview as any).impact).toContain("Creates a copper pour on Inner3 (layer 17)");
      expect(ok.operation.layerLabel).toBe("Inner3 (layer 17)");

      await expect(
        preparePcbCopperKeepoutMutation(() => api as any, {
          entity: "copperZone",
          action: "create",
          net: "VOUT",
          layer: "Inner5",
          points: swOutline
        })
      ).rejects.toThrow(/Inner5 \(layer 19\) is not in this board's layer stack.*Inner1 "GND" \(layer 15\)/);
    });

    it("rejects an outline without area at prepare", async () => {
      const api = createNativeApi();
      await expect(
        preparePcbCopperKeepoutMutation(() => api as any, {
          entity: "copperZone",
          action: "create",
          net: "VOUT",
          points: [
            { x: 0, y: 0 },
            { x: 10, y: 0 },
            { x: 20, y: 0 }
          ]
        })
      ).rejects.toThrow(/zero area/);
    });

    it("creates a static fill with properties.kind 'fill'", async () => {
      const api = createNativeApi();
      const { res: prepared, operation } = await prepareAndGetOperation(api, {
        entity: "copperZone",
        action: "create",
        net: "SW1",
        layer: 1,
        points: swOutline,
        fillType: "solid",
        properties: { kind: "fill" }
      });
      expect(operation).toMatchObject({ kind: "fill", fillMode: 0 });
      expect((prepared.preview as any).impact).toContain("Creates a static copper fill on TopLayer (layer 1)");
      expect((prepared.preview as any).impact).toContain("no clearance to other nets");
      const res = await executePcbCopperKeepoutMutation(() => api as any, operation);
      const args = api.pcb_PrimitiveFill.create.mock.calls[0] as unknown[];
      expect(args[0]).toBe(1);
      expect(args[2]).toBe("SW1");
      expect(api.pcb_PrimitivePour.create).not.toHaveBeenCalled();
      expect(res.readback).toMatchObject({ kind: "fill", method: "pcb_PrimitiveFill.create" });

      await expect(
        preparePcbCopperKeepoutMutation(() => api as any, {
          entity: "copperZone",
          action: "create",
          net: "SW1",
          points: swOutline,
          fillType: "hatched",
          properties: { kind: "fill" }
        })
      ).rejects.toThrow(/always solid/);
      await expect(
        preparePcbCopperKeepoutMutation(() => api as any, {
          entity: "copperZone",
          action: "create",
          net: "SW1",
          points: swOutline,
          properties: { kind: "fill", pourName: "X" }
        })
      ).rejects.toThrow(/pours only/);
    });

    it("creates a static fill through pcb_PrimitiveFill.create without a refill", async () => {
      const api = createNativeApi();
      const { operation } = await prepareAndGetOperation(api, {
        entity: "copperZone",
        action: "create",
        net: "SW1",
        layer: "BottomLayer",
        points: swOutline,
        fillType: "fill"
      });
      const res = await executePcbCopperKeepoutMutation(() => api as any, operation);
      const args = api.pcb_PrimitiveFill.create.mock.calls[0] as unknown[];
      expect(args[0]).toBe(2);
      expect(args[1]).toBeInstanceOf(FakePolygon);
      expect(args[2]).toBe("SW1");
      expect(args[3]).toBe(0);
      expect(api.pcb_PrimitivePour.create).not.toHaveBeenCalled();
      expect(res.readback).toMatchObject({ kind: "fill", method: "pcb_PrimitiveFill.create" });
      expect(res.readback.rebuild).toBeUndefined();
    });

    it("modifies outline and fill method through pcb_PrimitivePour.modify and refills", async () => {
      const api = createNativeApi();
      const { res: prepared, operation } = await prepareAndGetOperation(api, {
        entity: "copperZone",
        action: "modify",
        zoneId: "pour-gnd",
        properties: { points: swOutline, fillType: "45grid" }
      });
      expect((prepared.preview as any).requestedAfter.fillType).toBe("45grid");
      const res = await executePcbCopperKeepoutMutation(() => api as any, operation, { primitiveId: "pour-gnd" });

      const [id, options] = api.pcb_PrimitivePour.modify.mock.calls[0];
      expect(id).toBe("pour-gnd");
      expect(options.pourFillMethod).toBe("45grid");
      expect(options.complexPolygon.getSource()).toEqual([100, 200, "L", 300, 200, 300, 260, 100, 260, 100, 200]);
      expect(api.pcb_PrimitivePour.rebuildCopperRegions).toHaveBeenCalledWith(["pour-gnd"]);
      expect((res.readback.zone as any).points).toEqual(swOutline);
      expect((res.readback.zone as any).fillType).toBe("45grid");
    });

    it("reports modify_failed when EasyEDA returns no pour", async () => {
      const api = createNativeApi();
      api.pcb_PrimitivePour.modify.mockResolvedValueOnce(undefined);
      const { operation } = await prepareAndGetOperation(api, {
        entity: "copperZone",
        action: "modify",
        zoneId: "pour-gnd",
        properties: { net: "VIN" }
      });
      await expect(executePcbCopperKeepoutMutation(() => api as any, operation)).rejects.toMatchObject({
        code: "modify_failed"
      });
    });

    it("deletes a pour and its orphaned poured copper", async () => {
      const api = createNativeApi();
      const { res: prepared, operation } = await prepareAndGetOperation(api, {
        entity: "copperZone",
        action: "delete",
        zoneId: "pour-gnd"
      });
      expect((prepared.preview as any).impact).toContain("and its poured copper");
      const res = await executePcbCopperKeepoutMutation(() => api as any, operation);
      expect(api.pcb_PrimitivePour.delete).toHaveBeenCalledWith(["pour-gnd"]);
      expect(api.pcb_PrimitivePoured.delete).toHaveBeenCalledWith(["poured-gnd"]);
      expect(res.readback).toMatchObject({ deleted: true, kind: "pour", orphanPouredRemoved: 1 });
    });

    it("deletes a static fill through pcb_PrimitiveFill.delete", async () => {
      const api = createNativeApi();
      const { operation } = await prepareAndGetOperation(api, {
        entity: "copperZone",
        action: "delete",
        zoneId: "fill-sw"
      });
      const res = await executePcbCopperKeepoutMutation(() => api as any, operation);
      expect(api.pcb_PrimitiveFill.delete).toHaveBeenCalledWith(["fill-sw"]);
      expect(api.pcb_PrimitivePour.delete).not.toHaveBeenCalled();
      expect(res.readback).toMatchObject({ deleted: true, kind: "fill" });
    });

    it("refills all pours, one pour, or one layer", async () => {
      const api = createNativeApi();
      const all = await prepareAndGetOperation(api, { entity: "copperZone", action: "rebuild" });
      const allRes = await executePcbCopperKeepoutMutation(() => api as any, all.operation);
      expect(api.pcb_PrimitivePour.rebuildAllCopperRegions).toHaveBeenCalled();
      expect(allRes.readback).toMatchObject({ method: "pcb_PrimitivePour.rebuildAllCopperRegions", pouredCount: 2 });

      const one = await prepareAndGetOperation(api, { entity: "copperZone", action: "rebuild", zoneId: "pour-vin" });
      await executePcbCopperKeepoutMutation(() => api as any, one.operation);
      expect(api.pcb_PrimitivePour.rebuildCopperRegions).toHaveBeenCalledWith(["pour-vin"]);

      const layer = await prepareAndGetOperation(api, { entity: "copperZone", action: "rebuild", layer: "Inner1" });
      expect(layer.operation.layer).toBe(15);
      const layerRes = await executePcbCopperKeepoutMutation(() => api as any, layer.operation);
      expect(api.pcb_PrimitivePour.rebuildCopperRegionsByLayer).toHaveBeenCalledWith(15);
      expect(layerRes.readback).toMatchObject({ layer: 15, pouredCount: 1 });
    });

    it("confirms pour create, modify, refill and delete through confirmedAction against a fresh baseline", async () => {
      // confirmedAction re-reads the baseline under the execution lock (readMutationBefore); it must read the same
      // fields this module stored at prepare, or every confirm would be refused as stale.
      const api = createNativeApi();
      const handlers = createActionHandlers(() => api as any, {} as any);
      const confirm = async (params: Record<string, unknown>) => {
        const preview = await preparePcbCopperKeepoutMutation(() => api as any, params);
        return handlers.confirmedAction({
          action: "mutation",
          params: { mutationId: preview.mutationId },
          confirmation: preview.confirmation
        });
      };

      const created = await confirm({
        entity: "copperZone",
        action: "create",
        net: "SW1",
        layer: 1,
        points: swOutline
      });
      expect(created).toMatchObject({ status: "applied" });
      const newId = api.state.pours.at(-1)!.getState_PrimitiveId();

      await expect(
        confirm({ entity: "copperZone", action: "modify", zoneId: newId, properties: { fillType: "45grid" } })
      ).resolves.toMatchObject({ status: "applied" });
      await expect(confirm({ entity: "copperZone", action: "rebuild" })).resolves.toMatchObject({ status: "applied" });
      await expect(confirm({ entity: "copperZone", action: "rebuild", layer: "Inner1" })).resolves.toMatchObject({
        status: "applied"
      });
      await expect(confirm({ entity: "copperZone", action: "delete", zoneId: newId })).resolves.toMatchObject({
        status: "applied"
      });
    });

    it("blocks a confirmed pour refill when the pours changed after the preview", async () => {
      const api = createNativeApi();
      const preview = await preparePcbCopperKeepoutMutation(() => api as any, {
        entity: "copperZone",
        action: "rebuild"
      });
      api.state.pours.pop();
      await expect(
        createActionHandlers(() => api as any, {} as any).confirmedAction({
          action: "mutation",
          params: { mutationId: preview.mutationId },
          confirmation: preview.confirmation
        })
      ).rejects.toMatchObject({ code: "stale_mutation" });
      expect(api.pcb_PrimitivePour.rebuildAllCopperRegions).not.toHaveBeenCalled();
    });

    it("refuses to refill a static fill", async () => {
      const api = createNativeApi();
      await expect(
        preparePcbCopperKeepoutMutation(() => api as any, {
          entity: "copperZone",
          action: "rebuild",
          zoneId: "fill-sw"
        })
      ).rejects.toThrow(/static copper fill/);
    });

    describe("plane zones (inner plane layers)", () => {
      function createPlaneApi() {
        const api: any = createNativeApi();
        api.pcb_Layer = {
          getAllLayers: vi.fn(async () => [
            { id: 1, name: "TopLayer", type: "SIGNAL", layerStatus: 1 },
            { id: 2, name: "BottomLayer", type: "SIGNAL", layerStatus: 1 },
            { id: 15, name: "GND", type: "PLANE", layerStatus: 1 },
            { id: 16, name: "Inner2", type: "SIGNAL", layerStatus: 1 },
            { id: 18, name: "GND2", type: "PLANE", layerStatus: 1 },
            { id: 20, name: "Inner6", type: "PLANE", layerStatus: 0 }
          ])
        };
        // Plane copper is poured without a pour frame.
        api.state.poured.push(makePoured("plane-poured-gnd2", undefined as any, 18));
        api.pcb_PrimitivePour.rebuildCopperRegionsByLayer.mockImplementation(async (layer: number | number[]) =>
          (Array.isArray(layer) ? layer : [layer]).map((id) => makePoured(`plane-${id}`, undefined as any, id))
        );
        return api;
      }

      it("explains how to refill a plane zone id the API does not list", async () => {
        const api = createPlaneApi();
        const attempt = preparePcbCopperKeepoutMutation(() => api, {
          entity: "copperZone",
          action: "rebuild",
          zoneId: "4b1039a0dc43d633"
        });
        await expect(attempt).rejects.toMatchObject({ code: "not_found" });
        await expect(attempt).rejects.toThrow(/layer: 15 \(GND\) or 18 \(GND2\), or layer: "planes"/);
      });

      it("refills the layer of a plane zone passed with its layer", async () => {
        const api = createPlaneApi();
        const { res, operation } = await prepareAndGetOperation(api, {
          entity: "copperZone",
          action: "rebuild",
          zoneId: "4b1039a0dc43d633",
          layer: 15
        });
        expect(operation).toMatchObject({ layer: 15, planeZoneId: "4b1039a0dc43d633" });
        expect(operation.zoneId).toBeUndefined();
        expect((res.preview as any).impact).toContain('Inner1 "GND" (layer 15), including plane zone 4b1039a0dc43d633');
        const done = await executePcbCopperKeepoutMutation(() => api, operation);
        expect(api.pcb_PrimitivePour.rebuildCopperRegionsByLayer).toHaveBeenCalledWith(15);
        expect(done.readback).toMatchObject({
          planeZoneId: "4b1039a0dc43d633",
          includesPlanes: true,
          planePouredCount: 1
        });
        expect(done.readback.warnings).toBeUndefined();
      });

      it("finds a plane zone's layer from its poured copper", async () => {
        const api = createPlaneApi();
        const { operation } = await prepareAndGetOperation(api, {
          entity: "copperZone",
          action: "rebuild",
          zoneId: "plane-poured-gnd2"
        });
        expect(operation).toMatchObject({ layer: 18, planeZoneId: "plane-poured-gnd2" });
      });

      it("refills all plane layers, or plane layers by board name", async () => {
        const api = createPlaneApi();
        const planes = await prepareAndGetOperation(api, { entity: "copperZone", action: "rebuild", layer: "planes" });
        expect(planes.operation.layer).toEqual([15, 18]);
        await executePcbCopperKeepoutMutation(() => api, planes.operation);
        expect(api.pcb_PrimitivePour.rebuildCopperRegionsByLayer).toHaveBeenCalledWith([15, 18]);

        const named = await prepareAndGetOperation(api, {
          entity: "copperZone",
          action: "rebuild",
          layer: "GND2, Inner1"
        });
        expect(named.operation.layer).toEqual([18, 15]);
        await expect(
          preparePcbCopperKeepoutMutation(() => api, { entity: "copperZone", action: "rebuild", layer: "PWR" })
        ).rejects.toThrow(/board copper layers: TopLayer \(layer 1\).*Inner1 "GND" \(layer 15\)/);
      });

      it("warns when the only rebuild API skips plane copper", async () => {
        const api = createPlaneApi();
        delete api.pcb_PrimitivePour.rebuildCopperRegionsByLayer;
        delete api.pcb_PrimitivePour.rebuildAllCopperRegions;
        const { operation } = await prepareAndGetOperation(api, {
          entity: "copperZone",
          action: "rebuild",
          layer: "planes"
        });
        const done = await executePcbCopperKeepoutMutation(() => api, operation);
        expect(done.readback).toMatchObject({
          method: "pcb_PrimitivePour.rebuildCopperRegions",
          includesPlanes: false
        });
        expect((done.readback.warnings as string[])[0]).toContain("does not refill plane copper");
      });
    });

    it("fails at prepare when no copper pour API exists, without touching pcb_PrimitiveRegion", async () => {
      const api = {
        dmt_SelectControl: { getCurrentDocumentInfo: vi.fn(async () => pcbDocInfo) },
        pcb_PrimitiveRegion: { getAll: vi.fn(async () => []), create: vi.fn(async () => undefined) }
      };
      await expect(
        preparePcbCopperKeepoutMutation(() => api as any, {
          entity: "copperZone",
          action: "create",
          net: "GND",
          points: swOutline
        })
      ).rejects.toMatchObject({ code: "api_unavailable" });
      expect(api.pcb_PrimitiveRegion.create).not.toHaveBeenCalled();
      const listed = await fetchPcbCopperZones(api as any);
      expect(listed).toMatchObject({ total: 0, source: "none" });
    });
  });
});
