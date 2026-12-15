import { beforeEach, describe, expect, it, vi } from "vitest";
import { createActionHandlers } from "../handlers/actionHandlers.js";
import { preparePcbComponentMutation, executePcbComponentMutation } from "./pcbComponentMutations.js";
import { executePcbTrackViaMutation, preparePcbTrackViaMutation } from "./pcbTrackViaMutations.js";
import { executePcbCopperKeepoutMutation } from "./pcbCopperKeepoutMutations.js";
import { executePcbExternalImportMutation, parseEasyEdaRouterJson } from "./pcbExternalImportMutations.js";
import { extensionMutations } from "./mutationManager.js";

const doc = { uuid: "pcb", parentProjectUuid: "project", documentType: 3 };
const via = { primitiveId: "via", net: "GND", x: 1, y: 1, diameter: 24, holeDiameter: 12 };
const track = { primitiveId: "track", net: "GND", layer: 1, startX: 0, startY: 0, endX: 100, endY: 0, lineWidth: 10 };

describe("mutation safety regressions", () => {
  beforeEach(() => extensionMutations.invalidateAll());

  it("blocks a manual component change after preview before dispatching any write", async () => {
    const component = { primitiveId: "u1", designator: "U1", x: 10, y: 20, layer: 1 };
    const modify = vi.fn(async (_id: string, props: object) => Object.assign(component, props));
    const api = {
      dmt_SelectControl: { getCurrentDocumentInfo: async () => doc },
      pcb_PrimitiveComponent: { getAll: async () => [component], modify }
    };
    const preview = await preparePcbComponentMutation(() => api, { action: "move", component: "U1", dx: 5 });
    component.x = 100;
    await expect(
      createActionHandlers(() => api, {} as any).confirmedAction({
        action: "mutation",
        params: { mutationId: preview.mutationId },
        confirmation: preview.confirmation
      })
    ).rejects.toMatchObject({ code: "stale_mutation" });
    expect(modify).not.toHaveBeenCalled();
    expect(component.x).toBe(100);
  });

  it("applies an unchanged preview once and blocks a replay", async () => {
    const component = { primitiveId: "u1", designator: "U1", x: 10, y: 20, layer: 1 };
    const modify = vi.fn(async (_id: string, props: object) => Object.assign(component, props));
    const api = {
      dmt_SelectControl: { getCurrentDocumentInfo: async () => doc },
      pcb_PrimitiveComponent: { getAll: async () => [component], modify }
    };
    const preview = await preparePcbComponentMutation(() => api, { action: "move", component: "U1", dx: 5 });
    const handlers = createActionHandlers(() => api, {} as any);
    const params = {
      action: "mutation",
      params: { mutationId: preview.mutationId },
      confirmation: preview.confirmation
    };
    expect(await handlers.confirmedAction(params)).toMatchObject({ status: "applied", after: { x: 15 } });
    await expect(handlers.confirmedAction(params)).rejects.toMatchObject({ code: "mutation_already_applied" });
    expect(modify).toHaveBeenCalledOnce();
  });

  it("marks an outcome unknown when the active document changes during the SDK write", async () => {
    let active = doc;
    const component = { primitiveId: "u1", designator: "U1", x: 10, y: 20, layer: 1 };
    const api = {
      dmt_SelectControl: { getCurrentDocumentInfo: async () => active },
      pcb_PrimitiveComponent: {
        getAll: async () => [component],
        modify: async (_id: string, props: object) => {
          Object.assign(component, props);
          active = { ...doc, uuid: "other" };
        }
      }
    };
    const preview = await preparePcbComponentMutation(() => api, { action: "move", component: "U1", dx: 5 });
    expect(
      await createActionHandlers(() => api, {} as any).confirmedAction({
        action: "mutation",
        params: { mutationId: preview.mutationId },
        confirmation: preview.confirmation
      })
    ).toMatchObject({ status: "unknown" });
  });

  // The track/via code is the live-verified version from claude/copper-pours: a create that returns nothing fails
  // with create_failed (EasyEDA did not create it), and a readback that cannot find the new primitive fails with
  // readback_failed, which the mutation lifecycle reports as an unknown outcome.
  it("cannot verify a create returning undefined using an old via or track", async () => {
    const api = {
      pcb_PrimitiveVia: { create: async () => undefined, getAll: async () => [via] },
      pcb_PrimitiveTrack: { create: async () => undefined, getAll: async () => [track] }
    };
    await expect(
      executePcbTrackViaMutation(() => api, { entity: "via", action: "create", net: "GND", x: 900, y: 900 })
    ).rejects.toMatchObject({ code: "create_failed" });
    await expect(
      executePcbTrackViaMutation(() => api, { entity: "track", action: "create", ...track })
    ).rejects.toMatchObject({ code: "create_failed" });
  });

  it("does not accept an unrelated same-net via when create returns no id", async () => {
    const api = {
      pcb_PrimitiveVia: { create: async () => ({}), getAll: async () => [via] }
    };
    await expect(
      executePcbTrackViaMutation(() => api, { entity: "via", action: "create", net: "GND", x: 900, y: 900 })
    ).rejects.toMatchObject({ code: "readback_failed" });
    await expect(
      executePcbTrackViaMutation(() => api, { entity: "via", action: "create", net: "GND", x: 1, y: 1 })
    ).resolves.toMatchObject({ readback: { primitiveId: "via" } });
  });

  it("exposes a failed readback as unknown and prevents replay through confirmedAction", async () => {
    let vias = [via];
    const modify = vi.fn(async () => {
      vias = [];
    });
    const api = {
      dmt_SelectControl: { getCurrentDocumentInfo: async () => doc },
      pcb_PrimitiveVia: { getAll: async () => vias, modify }
    };
    const preview = await preparePcbTrackViaMutation(() => api, {
      entity: "via",
      action: "modify",
      viaId: "via",
      properties: { x: 900 }
    });
    const handlers = createActionHandlers(() => api, {} as any);
    const params = {
      action: "mutation",
      params: { mutationId: preview.mutationId },
      confirmation: preview.confirmation
    };
    expect(await handlers.confirmedAction(params)).toMatchObject({ status: "unknown" });
    await expect(handlers.confirmedAction(params)).rejects.toMatchObject({ code: "mutation_invalid_state" });
    expect(modify).toHaveBeenCalledOnce();
  });

  it.each([{ diameter: -1 }, { diameter: 10, holeDiameter: 12 }])(
    "rejects invalid via dimensions: %o",
    async (dimensions) => {
      const api = { dmt_SelectControl: { getCurrentDocumentInfo: async () => doc } };
      await expect(
        preparePcbTrackViaMutation(() => api, {
          entity: "via",
          action: "create",
          net: "GND",
          x: 1,
          y: 1,
          ...dimensions
        })
      ).rejects.toMatchObject({ code: "invalid_parameters" });
    }
  );

  it("does not claim component deletion if the SDK read failed", async () => {
    const api = {
      pcb_PrimitiveComponent: {
        delete: async () => true,
        getAll: async () => {
          throw new Error("offline");
        }
      }
    };
    await expect(executePcbComponentMutation(() => api, { action: "delete", primitiveId: "u1" })).rejects.toThrow(
      "offline"
    );
  });

  it.each(["copperZone", "keepout"] as const)(
    "does not reuse an old %s when create returns undefined",
    async (entity) => {
      const primitive = { primitiveId: "old", net: "GND", layer: 1 };
      const api = {
        pcb_PrimitiveCopperArea: { create: async () => undefined, getAll: async () => [primitive] },
        pcb_PrimitiveKeepout: { create: async () => undefined, getAll: async () => [primitive] }
      };
      await expect(
        executePcbCopperKeepoutMutation(() => api, { entity, action: "create", net: "GND", layer: 1, points: [] })
      ).rejects.toMatchObject({ code: "readback_failed" });
    }
  );

  it("does not accept an external import's returned IDs when they are absent from editor readback", async () => {
    const parsedData = parseEasyEdaRouterJson({ routes: [{ net: "GND", startX: 0, startY: 0, endX: 10, endY: 0 }] });
    const api = { pcb_PrimitiveTrack: { create: async () => "missing", getAll: async () => [] } };
    await expect(executePcbExternalImportMutation(() => api, { parsedData })).rejects.toMatchObject({
      code: "write_readback_unknown"
    });
  });
});
