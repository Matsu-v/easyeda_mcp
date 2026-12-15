import { beforeEach, describe, expect, it, vi } from "vitest";
import { extensionMutations } from "./mutationManager.js";
import {
  executePcbTrackViaMutation,
  fetchPcbTracks,
  fetchPcbVias,
  normalizePcbTrack,
  normalizePcbVia,
  preparePcbTrackViaMutation
} from "./pcbTrackViaMutations.js";

describe("pcbTrackViaMutations", () => {
  beforeEach(() => {
    extensionMutations.invalidateAll();
  });

  const pcbDocInfo = {
    uuid: "pcb-doc-1",
    documentType: 3,
    parentProjectUuid: "proj-1",
    name: "Board.PcbDoc"
  };

  const mockTrack1 = {
    getState_PrimitiveId: () => "trk-1",
    getState_Net: () => "GND",
    getState_Layer: () => 1,
    getState_LineWidth: () => 0.254,
    getState_StartX: () => 10,
    getState_StartY: () => 10,
    getState_EndX: () => 30,
    getState_EndY: () => 10,
    getState_PrimitiveLock: () => false
  };

  const mockTrack2 = {
    getState_PrimitiveId: () => "trk-2",
    getState_Net: () => "VCC",
    getState_Layer: () => 2,
    getState_LineWidth: () => 0.5,
    getState_StartX: () => 5,
    getState_StartY: () => 5,
    getState_EndX: () => 5,
    getState_EndY: () => 25,
    getState_PrimitiveLock: () => false
  };

  const mockVia1 = {
    getState_PrimitiveId: () => "via-1",
    getState_Net: () => "GND",
    getState_X: () => 20,
    getState_Y: () => 20,
    getState_Diameter: () => 0.6,
    getState_HoleDiameter: () => 0.3,
    getState_StartLayer: () => 1,
    getState_EndLayer: () => 2,
    getState_PrimitiveLock: () => false
  };

  function createMockApi(tracks: any[] = [mockTrack1, mockTrack2], vias: any[] = [mockVia1]) {
    return {
      dmt_SelectControl: {
        getCurrentDocumentInfo: vi.fn(async () => pcbDocInfo)
      },
      pcb_PrimitiveTrack: {
        getAll: vi.fn(async () => tracks),
        create: vi.fn(async (params) => ({
          getState_PrimitiveId: () => "trk-created-1",
          ...params
        })),
        modify: vi.fn(async () => true),
        delete: vi.fn(async () => true)
      },
      pcb_PrimitiveVia: {
        getAll: vi.fn(async () => vias),
        create: vi.fn(async (params) => ({
          getState_PrimitiveId: () => "via-created-1",
          ...params
        })),
        modify: vi.fn(async () => true),
        delete: vi.fn(async () => true)
      }
    };
  }

  describe("normalization", () => {
    it("normalizes track and calculates euclidean length", () => {
      const normalized = normalizePcbTrack(mockTrack1);
      expect(normalized).toBeDefined();
      expect(normalized?.primitiveId).toBe("trk-1");
      expect(normalized?.net).toBe("GND");
      expect(normalized?.layer).toBe(1);
      expect(normalized?.lineWidth).toBe(0.254);
      expect(normalized?.length).toBe(20);
    });

    it("normalizes via with coordinates and drill diameter", () => {
      const normalized = normalizePcbVia(mockVia1);
      expect(normalized).toBeDefined();
      expect(normalized?.primitiveId).toBe("via-1");
      expect(normalized?.net).toBe("GND");
      expect(normalized?.x).toBe(20);
      expect(normalized?.y).toBe(20);
      expect(normalized?.diameter).toBe(0.6);
      expect(normalized?.holeDiameter).toBe(0.3);
    });
  });

  describe("fetchPcbTracks & fetchPcbVias", () => {
    it("filters tracks by net and layer", async () => {
      const api = createMockApi();
      const result = await fetchPcbTracks(api, { net: "GND" });
      expect(result.total).toBe(2);
      expect(result.count).toBe(1);
      expect(result.tracks[0].primitiveId).toBe("trk-1");

      const layer2Result = await fetchPcbTracks(api, { layer: 2 });
      expect(layer2Result.count).toBe(1);
      expect(layer2Result.tracks[0].primitiveId).toBe("trk-2");
    });

    it("filters vias by net", async () => {
      const api = createMockApi();
      const result = await fetchPcbVias(api, { net: "GND" });
      expect(result.total).toBe(1);
      expect(result.count).toBe(1);
      expect(result.vias[0].primitiveId).toBe("via-1");
    });
  });

  describe("preparePcbTrackViaMutation", () => {
    it("prepares track creation mutation", async () => {
      const api = createMockApi();
      const result = (await preparePcbTrackViaMutation(() => api, {
        entity: "track",
        action: "create",
        net: "GND",
        layer: 1,
        startX: 0,
        startY: 0,
        endX: 10,
        endY: 0,
        lineWidth: 0.3
      })) as any;

      expect(result.mutationId).toBeDefined();
      expect(result.confirmation).toBe(`CONFIRM pcb:createTrack ${result.mutationId}`);
      expect(result.preview.impact).toContain("Creates PCB track on layer 1");
    });

    it("prepares track modification mutation with before snapshot", async () => {
      const api = createMockApi();
      const result = (await preparePcbTrackViaMutation(() => api, {
        entity: "track",
        action: "modify",
        trackId: "trk-1",
        properties: { lineWidth: 0.4 }
      })) as any;

      expect(result.mutationId).toBeDefined();
      expect(result.confirmation).toBe(`CONFIRM pcb:modifyTrack ${result.mutationId}`);
      expect(result.preview.before.lineWidth).toBe(0.254);
    });

    it("prepares track deletion mutation with destructive preview", async () => {
      const api = createMockApi();
      const result = (await preparePcbTrackViaMutation(() => api, {
        entity: "track",
        action: "delete",
        trackId: "trk-1"
      })) as any;

      expect(result.mutationId).toBeDefined();
      expect(result.confirmation).toBe(`CONFIRM pcb:deleteTrack ${result.mutationId}`);
      expect(result.preview.impact).toContain("Destructively deletes PCB track trk-1");
    });

    it("prepares via creation mutation", async () => {
      const api = createMockApi();
      const result = (await preparePcbTrackViaMutation(() => api, {
        entity: "via",
        action: "create",
        net: "VCC",
        x: 50,
        y: 60,
        diameter: 0.8,
        holeDiameter: 0.4
      })) as any;

      expect(result.mutationId).toBeDefined();
      expect(result.confirmation).toBe(`CONFIRM pcb:createVia ${result.mutationId}`);
      expect(result.preview.impact).toContain("Creates PCB via at (50, 60)");
    });

    it("prepares via modification and deletion mutations", async () => {
      const api = createMockApi();
      const modResult = (await preparePcbTrackViaMutation(() => api, {
        entity: "via",
        action: "modify",
        viaId: "via-1",
        properties: { diameter: 0.7 }
      })) as any;
      expect(modResult.confirmation).toBe(`CONFIRM pcb:modifyVia ${modResult.mutationId}`);

      const delResult = (await preparePcbTrackViaMutation(() => api, {
        entity: "via",
        action: "delete",
        viaId: "via-1"
      })) as any;
      expect(delResult.confirmation).toBe(`CONFIRM pcb:deleteVia ${delResult.mutationId}`);
    });

    it("rejects when document is not a PCB", async () => {
      const api = createMockApi();
      api.dmt_SelectControl.getCurrentDocumentInfo = vi.fn(async () => ({ documentType: 1 })); // Schematic
      await expect(
        preparePcbTrackViaMutation(() => api, {
          entity: "track",
          action: "create",
          net: "GND",
          startX: 0,
          startY: 0,
          endX: 1,
          endY: 1
        })
      ).rejects.toThrow("active PCB document");
    });

    it("asserts target match", async () => {
      const api = createMockApi();
      await expect(
        preparePcbTrackViaMutation(() => api, {
          entity: "track",
          action: "create",
          net: "GND",
          startX: 0,
          startY: 0,
          endX: 1,
          endY: 1,
          target: { documentId: "wrong-id" }
        })
      ).rejects.toThrow("Active document");
    });
  });

  describe("executePcbTrackViaMutation", () => {
    it("executes track create and verifies readback", async () => {
      const createdTrack = {
        getState_PrimitiveId: () => "trk-created-1",
        getState_Net: () => "GND",
        getState_Layer: () => 1,
        getState_LineWidth: () => 0.254,
        getState_StartX: () => 0,
        getState_StartY: () => 0,
        getState_EndX: () => 10,
        getState_EndY: () => 0
      };
      const api = createMockApi([mockTrack1, mockTrack2, createdTrack]);

      const res = await executePcbTrackViaMutation(() => api, {
        entity: "track",
        action: "create",
        net: "GND",
        layer: 1,
        startX: 0,
        startY: 0,
        endX: 10,
        endY: 0,
        lineWidth: 0.254
      });

      expect(res.executed).toBe(true);
      expect(res.readback.primitiveId).toBe("trk-created-1");
    });

    it("executes track modify and verifies readback", async () => {
      const modifiedTrack = {
        getState_PrimitiveId: () => "trk-1",
        getState_Net: () => "GND",
        getState_Layer: () => 1,
        getState_LineWidth: () => 0.5,
        getState_StartX: () => 10,
        getState_StartY: () => 10,
        getState_EndX: () => 30,
        getState_EndY: () => 10
      };
      const api = createMockApi([modifiedTrack, mockTrack2]);

      const res = await executePcbTrackViaMutation(() => api, {
        entity: "track",
        action: "modify",
        trackId: "trk-1",
        properties: { lineWidth: 0.5 }
      });

      expect(res.executed).toBe(true);
      expect((res.readback.track as any).lineWidth).toBe(0.5);
    });

    it("executes track delete and verifies removal on readback", async () => {
      // api returning only mockTrack2 (mockTrack1 deleted)
      const api = createMockApi([mockTrack2]);

      const res = await executePcbTrackViaMutation(() => api, {
        entity: "track",
        action: "delete",
        trackId: "trk-1"
      });

      expect(res.executed).toBe(true);
      expect(res.readback.deleted).toBe(true);
    });

    it("executes via create, modify and delete with readback", async () => {
      const createdVia = {
        getState_PrimitiveId: () => "via-created-1",
        getState_Net: () => "VCC",
        getState_X: () => 50,
        getState_Y: () => 50,
        getState_Diameter: () => 0.8,
        getState_HoleDiameter: () => 0.4
      };
      const api = createMockApi([], [createdVia]);

      const createRes = await executePcbTrackViaMutation(() => api, {
        entity: "via",
        action: "create",
        net: "VCC",
        x: 50,
        y: 50,
        diameter: 0.8,
        holeDiameter: 0.4
      });
      expect(createRes.executed).toBe(true);
      expect(createRes.readback.primitiveId).toBe("via-created-1");

      // Delete via
      const emptyApi = createMockApi([], []);
      const delRes = await executePcbTrackViaMutation(() => emptyApi, {
        entity: "via",
        action: "delete",
        viaId: "via-created-1"
      });
      expect(delRes.executed).toBe(true);
      expect(delRes.readback.deleted).toBe(true);
    });
  });

  describe("official EasyEDA Pro API (pcb_PrimitiveLine / pcb_PrimitiveVia positional create)", () => {
    function makeLine(id: string, args: unknown[]) {
      const [net, layer, startX, startY, endX, endY, lineWidth] = args as [
        string,
        number,
        number,
        number,
        number,
        number,
        number
      ];
      return {
        getState_PrimitiveId: () => id,
        getState_Net: () => net,
        getState_Layer: () => layer,
        getState_StartX: () => startX,
        getState_StartY: () => startY,
        getState_EndX: () => endX,
        getState_EndY: () => endY,
        getState_LineWidth: () => lineWidth,
        getState_PrimitiveLock: () => false
      };
    }

    function makeVia(id: string, args: unknown[]) {
      const [net, x, y, holeDiameter, diameter, viaType] = args as [string, number, number, number, number, number?];
      return {
        getState_PrimitiveId: () => id,
        getState_Net: () => net,
        getState_X: () => x,
        getState_Y: () => y,
        getState_HoleDiameter: () => holeDiameter,
        getState_Diameter: () => diameter,
        getState_ViaType: () => viaType ?? 0,
        getState_PrimitiveLock: () => false
      };
    }

    function createOfficialApi() {
      const lines: any[] = [];
      const vias: any[] = [];
      return {
        dmt_SelectControl: { getCurrentDocumentInfo: vi.fn(async () => pcbDocInfo) },
        pcb_PrimitiveLine: {
          getAll: vi.fn(async () => lines),
          create: vi.fn(async (...args: unknown[]) => {
            // Mirrors EasyEDA's check that rejected the old argument order.
            if (typeof args[0] !== "string" || typeof args[6] !== "number" || (args[6] as number) <= 0) {
              throw new Error(`INVALID_PARAM: line width must be > 0 (received ${String(args[6])})`);
            }
            const line = makeLine(`line-${lines.length + 1}`, args);
            lines.push(line);
            return line;
          }),
          modify: vi.fn(async () => true),
          delete: vi.fn(async () => true)
        },
        pcb_PrimitiveVia: {
          getAll: vi.fn(async () => vias),
          create: vi.fn(async (...args: unknown[]) => {
            if (
              typeof args[0] !== "string" ||
              typeof args[3] !== "number" ||
              (args[4] as number) <= (args[3] as number)
            ) {
              throw new Error("INVALID_PARAM: diameter must be greater than holeDiameter");
            }
            const via = makeVia(`via-${vias.length + 1}`, args);
            vias.push(via);
            return via;
          }),
          modify: vi.fn(async () => true),
          delete: vi.fn(async () => true)
        },
        // Not part of the official API: must not be preferred when pcb_PrimitiveLine exists.
        pcb_PrimitiveTrack: { create: vi.fn(async () => undefined) }
      };
    }

    async function prepareAndExecute(api: any, params: Record<string, unknown>) {
      const prepared = await preparePcbTrackViaMutation(() => api, params);
      const record = extensionMutations.get(String(prepared.mutationId));
      const result = await executePcbTrackViaMutation(() => api, record.operation as any);
      return { prepared, result };
    }

    it("creates a track with create(net, layer, startX, startY, endX, endY, lineWidth)", async () => {
      const api = createOfficialApi();
      const { prepared, result } = await prepareAndExecute(api, {
        entity: "track",
        action: "create",
        net: "CGND",
        layer: "TopLayer",
        startX: 19302.6,
        startY: 2100,
        endX: 19402.6,
        endY: 2100,
        lineWidth: 40
      });
      expect(api.pcb_PrimitiveLine.create).toHaveBeenCalledWith("CGND", 1, 19302.6, 2100, 19402.6, 2100, 40);
      expect(api.pcb_PrimitiveTrack.create).not.toHaveBeenCalled();
      expect((prepared.preview as any).impact).toContain("width: 40 mil");
      expect(prepared.warnings).toBeUndefined();
      expect(result.readback).toMatchObject({ primitiveId: "line-1", method: "pcb_PrimitiveLine.create" });
      expect(result.readback.track).toMatchObject({ net: "CGND", layer: 1, lineWidth: 40, length: 100 });
    });

    it("resolves inner layers, defaults the width to 10 mil and passes primitiveLock", async () => {
      const api = createOfficialApi();
      await prepareAndExecute(api, {
        entity: "track",
        action: "create",
        net: "PGND",
        layer: "Inner1",
        startX: 0,
        startY: 0,
        endX: 50,
        endY: 0,
        properties: { primitiveLock: true }
      });
      expect(api.pcb_PrimitiveLine.create).toHaveBeenCalledWith("PGND", 15, 0, 0, 50, 0, 10, true);
    });

    it("warns when a track width looks like mm and rejects non-copper layers", async () => {
      const api = createOfficialApi();
      const prepared = await preparePcbTrackViaMutation(() => api as any, {
        entity: "track",
        action: "create",
        net: "PGND",
        startX: 0,
        startY: 0,
        endX: 50,
        endY: 0,
        lineWidth: 0.254
      });
      expect(prepared.warnings).toEqual([expect.stringContaining("0.254 mm would be 10 mil")]);
      await expect(
        preparePcbTrackViaMutation(() => api as any, {
          entity: "track",
          action: "create",
          net: "PGND",
          layer: "TopSilkscreen",
          startX: 0,
          startY: 0,
          endX: 50,
          endY: 0
        })
      ).rejects.toThrow(/not a copper layer/);
    });

    it("reports create_failed when EasyEDA returns no line", async () => {
      const api = createOfficialApi();
      api.pcb_PrimitiveLine.create.mockResolvedValueOnce(undefined as any);
      await expect(
        prepareAndExecute(api, {
          entity: "track",
          action: "create",
          net: "VIN",
          startX: 0,
          startY: 0,
          endX: 10,
          endY: 0
        })
      ).rejects.toMatchObject({ code: "create_failed" });
    });

    it("creates a via with create(net, x, y, holeDiameter, diameter) and mil defaults", async () => {
      const api = createOfficialApi();
      const { prepared, result } = await prepareAndExecute(api, {
        entity: "via",
        action: "create",
        net: "PGND",
        x: 19350,
        y: 2150
      });
      expect(api.pcb_PrimitiveVia.create).toHaveBeenCalledWith("PGND", 19350, 2150, 12, 24);
      expect((prepared.preview as any).impact).toContain("outer: 24 mil, drill: 12 mil");
      expect(result.readback).toMatchObject({ primitiveId: "via-1", method: "pcb_PrimitiveVia.create" });
      expect(result.readback.via).toMatchObject({ net: "PGND", x: 19350, y: 2150, diameter: 24, holeDiameter: 12 });
    });

    it("passes explicit sizes and a stitching via type", async () => {
      const api = createOfficialApi();
      const { result } = await prepareAndExecute(api, {
        entity: "via",
        action: "create",
        net: "PGND",
        x: 100,
        y: 200,
        diameter: 20,
        holeDiameter: 10,
        properties: { viaType: "stitching" }
      });
      expect(api.pcb_PrimitiveVia.create).toHaveBeenCalledWith("PGND", 100, 200, 10, 20, 2);
      expect(result.readback.via).toMatchObject({ viaType: 2 });
    });

    it("rejects a via whose hole is not smaller than its diameter, and unknown options", async () => {
      const api = createOfficialApi();
      const base = { entity: "via", action: "create", net: "PGND", x: 0, y: 0 };
      await expect(
        preparePcbTrackViaMutation(() => api as any, { ...base, diameter: 0.6, holeDiameter: 0.3 })
      ).resolves.toMatchObject({ warnings: expect.arrayContaining([expect.stringContaining("not mm")]) });
      await expect(
        preparePcbTrackViaMutation(() => api as any, { ...base, diameter: 12, holeDiameter: 12 })
      ).rejects.toThrow(/0 < holeDiameter < diameter/);
      await expect(
        preparePcbTrackViaMutation(() => api as any, { ...base, properties: { tented: true } })
      ).rejects.toThrow(/Unsupported via create option/);
    });

    it("finds the track under new ids when EasyEDA merges the new line into collinear copper", async () => {
      const api = createOfficialApi();
      // EasyEDA drops the created line and extends an existing collinear CGND track over it.
      api.pcb_PrimitiveLine.create.mockImplementationOnce(async (...args: unknown[]) => makeLine("line-gone", args));
      api.pcb_PrimitiveLine.getAll.mockResolvedValue([
        makeLine("merged-7", ["CGND", 1, 0, 100, 300, 100, 20]),
        makeLine("other-net", ["VIN", 1, 0, 100, 300, 100, 20])
      ]);
      const { result } = await prepareAndExecute(api, {
        entity: "track",
        action: "create",
        net: "CGND",
        startX: 100,
        startY: 100,
        endX: 300,
        endY: 100,
        lineWidth: 20
      });
      expect(result.readback).toMatchObject({
        primitiveId: "merged-7",
        primitiveIds: ["merged-7"],
        createdId: "line-gone",
        mergedOrSplit: true
      });
      expect((result.readback.warnings as string[])[0]).toContain("'line-gone' no longer exists");
    });

    it("finds both halves when the new line ends mid-track and EasyEDA splits it", async () => {
      const api = createOfficialApi();
      api.pcb_PrimitiveLine.create.mockImplementationOnce(async (...args: unknown[]) => makeLine("line-gone", args));
      api.pcb_PrimitiveLine.getAll.mockResolvedValue([
        makeLine("part-b", ["CGND", 1, 50, 0, 100, 0, 10]),
        makeLine("part-a", ["CGND", 1, 0, 0, 50, 0, 10]),
        makeLine("branch", ["CGND", 1, 50, 0, 50, 80, 10])
      ]);
      const { result } = await prepareAndExecute(api, {
        entity: "track",
        action: "create",
        net: "CGND",
        startX: 0,
        startY: 0,
        endX: 100,
        endY: 0
      });
      expect(result.readback.primitiveIds).toEqual(["part-a", "part-b"]);
    });

    it("still reports readback_failed when no same-net copper covers the requested segment", async () => {
      const api = createOfficialApi();
      api.pcb_PrimitiveLine.create.mockImplementationOnce(async (...args: unknown[]) => makeLine("line-gone", args));
      api.pcb_PrimitiveLine.getAll.mockResolvedValue([makeLine("short", ["CGND", 1, 0, 0, 40, 0, 10])]);
      await expect(
        prepareAndExecute(api, {
          entity: "track",
          action: "create",
          net: "CGND",
          startX: 0,
          startY: 0,
          endX: 100,
          endY: 0
        })
      ).rejects.toMatchObject({ code: "readback_failed" });
    });

    it("warns after a via change that plane copper is not refilled", async () => {
      const api: any = createOfficialApi();
      api.pcb_Layer = {
        getAllLayers: vi.fn(async () => [
          { id: 1, name: "TopLayer", type: "SIGNAL", layerStatus: 1 },
          { id: 15, name: "GND", type: "PLANE", layerStatus: 1 },
          { id: 18, name: "GND2", type: "PLANE", layerStatus: 1 },
          { id: 20, name: "Inner6", type: "PLANE", layerStatus: 0 }
        ])
      };
      const { result } = await prepareAndExecute(api, { entity: "via", action: "create", net: "OUT_BB", x: 0, y: 0 });
      expect(result.readback.planeLayers).toEqual([
        { id: 15, name: "GND" },
        { id: 18, name: "GND2" }
      ]);
      expect((result.readback.warnings as string[])[0]).toContain(
        'Plane copper on Inner1 "GND" (layer 15), Inner4 "GND2" (layer 18) is not refilled'
      );
      expect((result.readback.warnings as string[])[0]).toContain('layer: "planes"');

      const noPlanes = createOfficialApi();
      const { result: plain } = await prepareAndExecute(noPlanes, {
        entity: "via",
        action: "create",
        net: "OUT_BB",
        x: 0,
        y: 0
      });
      expect(plain.readback.warnings).toBeUndefined();
    });

    it("reports create_failed when EasyEDA returns no via", async () => {
      const api = createOfficialApi();
      api.pcb_PrimitiveVia.create.mockResolvedValueOnce(undefined as any);
      await expect(
        prepareAndExecute(api, { entity: "via", action: "create", net: "PGND", x: 0, y: 0 })
      ).rejects.toMatchObject({
        code: "create_failed"
      });
    });
  });
});
