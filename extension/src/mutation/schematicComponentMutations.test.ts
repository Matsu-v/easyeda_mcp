import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  findComponentInSchematic,
  prepareSchematicComponentMutation,
  executeSchematicComponentMutation
} from "./schematicComponentMutations.js";
import { extensionMutations } from "./mutationManager.js";
import { createActionHandlers } from "../handlers/actionHandlers.js";
import { DrcRules } from "../drcRules.js";

describe("Schematic Component Mutations", () => {
  beforeEach(() => {
    extensionMutations.invalidateAll();
  });

  describe("findComponentInSchematic", () => {
    it("resolves component by primitiveId and by designator case-insensitively", async () => {
      const api = () => ({
        sch_PrimitiveComponent: {
          getAll: vi.fn(async () => [
            { primitiveId: "prim-1", designator: "R1", x: 100, y: 200, value: "10k" },
            { id: "prim-2", name: "U1", x: 500, y: 600, comment: "ESP32" }
          ])
        }
      });

      const byId = await findComponentInSchematic(api, "prim-1");
      expect(byId.primitiveId).toBe("prim-1");
      expect(byId.designator).toBe("R1");
      expect(byId.x).toBe(100);

      const byDesignator = await findComponentInSchematic(api, "r1");
      expect(byDesignator.primitiveId).toBe("prim-1");

      const byU1 = await findComponentInSchematic(api, "u1");
      expect(byU1.primitiveId).toBe("prim-2");
      expect(byU1.designator).toBe("U1");
    });

    it("throws component_not_found if component does not exist", async () => {
      const api = () => ({
        sch_PrimitiveComponent: {
          getAll: vi.fn(async () => [])
        }
      });

      await expect(findComponentInSchematic(api, "C99")).rejects.toThrow(/was not found/);
    });
  });

  describe("prepareSchematicComponentMutation", () => {
    const mockSchematicApi =
      (components: any[] = []) =>
      () => ({
        dmt_SelectControl: {
          getCurrentDocumentInfo: vi.fn(async () => ({
            uuid: "sch-doc-1",
            name: "Sheet1.SchDoc",
            documentType: 1
          }))
        },
        sch_PrimitiveComponent: {
          getAll: vi.fn(async () => components)
        }
      });

    it("prepares a create component mutation with preview and confirmation", async () => {
      const api = mockSchematicApi();
      const result = await prepareSchematicComponentMutation(api, {
        action: "create",
        device: "C1523",
        x: 1500,
        y: 2500,
        designator: "R1"
      });

      expect(result.mutationId).toBeDefined();
      expect(result.confirmation).toBe(`CONFIRM schematic:createComponent ${result.mutationId}`);
      expect(result.preview).toMatchObject({
        requestedAfter: {
          device: "C1523",
          x: 1500,
          y: 2500,
          designator: "R1"
        },
        changedKeys: ["device", "x", "y", "designator"]
      });
    });

    it("prepares a move component mutation with relative deltas", async () => {
      const api = mockSchematicApi([{ primitiveId: "prim-1", designator: "R1", x: 100, y: 200 }]);

      const result = await prepareSchematicComponentMutation(api, {
        action: "move",
        component: "R1",
        dx: 50,
        dy: -20
      });

      expect(result.preview).toMatchObject({
        before: { x: 100, y: 200 },
        requestedAfter: { x: 150, y: 180 },
        changedKeys: ["x", "y"]
      });
    });

    it("prepares an update component mutation", async () => {
      const api = mockSchematicApi([{ primitiveId: "prim-1", designator: "R1", x: 100, y: 200, value: "10k" }]);

      const result = await prepareSchematicComponentMutation(api, {
        action: "update",
        component: "R1",
        value: "22k",
        designator: "R2"
      });

      expect(result.preview).toMatchObject({
        before: { designator: "R1", value: "10k" },
        requestedAfter: { designator: "R2", value: "22k" },
        changedKeys: expect.arrayContaining(["designator", "value"])
      });
    });

    it("prepares a delete component mutation", async () => {
      const api = mockSchematicApi([{ primitiveId: "prim-1", designator: "R1", x: 100, y: 200 }]);

      const result = await prepareSchematicComponentMutation(api, {
        action: "delete",
        component: "prim-1"
      });

      expect(result.preview).toMatchObject({
        before: { primitiveId: "prim-1", designator: "R1" },
        requestedAfter: null,
        changedKeys: ["deleted"]
      });
    });

    it("rejects when active document is not schematic", async () => {
      const api = () => ({
        dmt_SelectControl: {
          getCurrentDocumentInfo: vi.fn(async () => ({
            uuid: "pcb-doc-1",
            documentType: 3
          }))
        }
      });

      await expect(
        prepareSchematicComponentMutation(api, { action: "create", device: "C1", x: 0, y: 0 })
      ).rejects.toThrow(/Schematic component mutations require an active schematic document/);
    });

    it("rejects when document target does not match", async () => {
      const api = mockSchematicApi();
      await expect(
        prepareSchematicComponentMutation(api, {
          action: "create",
          device: "C1",
          x: 0,
          y: 0,
          target: { documentId: "other-doc" }
        })
      ).rejects.toThrow(/Active document ID changed/);
    });
  });

  describe("executeSchematicComponentMutation & ActionHandler integration", () => {
    it("executes createComponent mutation and verifies readback", async () => {
      let createdDoc: any = null;
      const api = () => ({
        dmt_SelectControl: {
          getCurrentDocumentInfo: vi.fn(async () => ({
            uuid: "sch-doc-1",
            name: "Sheet1.SchDoc",
            documentType: 1
          }))
        },
        lib_Device: {
          search: vi.fn(async () => [{ uuid: "dev-c1523", name: "10k 0603" }])
        },
        sch_PrimitiveComponent: {
          getAll: vi.fn(async () => (createdDoc ? [createdDoc] : [])),
          create: vi.fn(async (device, x, y) => {
            createdDoc = { primitiveId: "prim-new-1", designator: "R10", x, y };
            return { getState_PrimitiveId: () => "prim-new-1" };
          }),
          modify: vi.fn(async (id, props) => {
            if (createdDoc) Object.assign(createdDoc, props);
          }),
          get: vi.fn(async (id) => (createdDoc?.primitiveId === id ? createdDoc : null))
        }
      });

      // 1. Prepare
      const prep = await prepareSchematicComponentMutation(api, {
        action: "create",
        device: "10k 0603",
        x: 1000,
        y: 2000,
        designator: "R10"
      });

      // 2. Apply via actionHandlers
      const actionHandlers = createActionHandlers(api, new DrcRules(api));
      const res = (await actionHandlers.confirmedAction({
        action: "mutation",
        confirmation: prep.confirmation,
        params: { mutationId: prep.mutationId }
      })) as any;

      expect(res.status).toBe("applied");
      expect(res.documentSaved).toBe(false);
      expect(res.after).toMatchObject({
        primitiveId: "prim-new-1",
        designator: "R10",
        x: 1000,
        y: 2000,
        verified: true
      });

      // 3. Query result via getMutationResult
      const queryRes = actionHandlers.getMutationResult({ mutationId: prep.mutationId }) as any;
      expect(queryRes.status).toBe("applied");
      expect(queryRes.after.verified).toBe(true);
    });

    it("executes moveComponent mutation and verifies readback position", async () => {
      const comp = { primitiveId: "prim-1", designator: "R1", x: 100, y: 200 };
      const api = () => ({
        dmt_SelectControl: {
          getCurrentDocumentInfo: vi.fn(async () => ({
            uuid: "sch-doc-1",
            documentType: 1
          }))
        },
        sch_PrimitiveComponent: {
          getAll: vi.fn(async () => [comp]),
          modify: vi.fn(async (id, props) => {
            if (props.x !== undefined) comp.x = props.x;
            if (props.y !== undefined) comp.y = props.y;
          })
        }
      });

      const prep = await prepareSchematicComponentMutation(api, {
        action: "move",
        component: "R1",
        x: 350,
        y: 450
      });

      const record = extensionMutations.get(String(prep.mutationId));
      const exec = await executeSchematicComponentMutation(record, api);

      expect(exec.executed).toBe(true);
      expect(exec.readback).toMatchObject({
        primitiveId: "prim-1",
        x: 350,
        y: 450,
        verified: true
      });
      expect(comp.x).toBe(350);
      expect(comp.y).toBe(450);
    });

    it("executes deleteComponent and verifies absence in readback", async () => {
      let components = [{ primitiveId: "prim-del", designator: "U5", x: 0, y: 0 }];
      const api = () => ({
        dmt_SelectControl: {
          getCurrentDocumentInfo: vi.fn(async () => ({
            uuid: "sch-doc-1",
            documentType: 1
          }))
        },
        sch_PrimitiveComponent: {
          getAll: vi.fn(async () => components),
          delete: vi.fn(async () => {
            components = [];
          })
        }
      });

      const prep = await prepareSchematicComponentMutation(api, {
        action: "delete",
        component: "U5"
      });

      const record = extensionMutations.get(String(prep.mutationId));
      const exec = await executeSchematicComponentMutation(record, api);

      expect(exec.executed).toBe(true);
      expect(exec.readback).toMatchObject({
        primitiveId: "prim-del",
        deleted: true,
        verified: true
      });
      expect(components).toHaveLength(0);
    });
  });

  // Seen in PlantDock V4: C32 on page USB-C and a CGND net flag on page Ethernet both carried primitive id e156.
  describe("page-local primitive ids", () => {
    type Page = "usbC" | "ethernet";

    function twoPageSchematic() {
      const pages: Record<Page, Array<Record<string, any>>> = {
        ethernet: [
          { primitiveId: "e156", designator: "", name: "CGND", componentType: "netflag", x: 900, y: 900 },
          { primitiveId: "e200", designator: "U7", x: 400, y: 400, value: "W5500" }
        ],
        usbC: [{ primitiveId: "e156", designator: "C32", x: 100, y: 200, value: "100nF" }]
      };
      const state = { active: "usbC" as Page };
      const onActivePage = (id: string) => pages[state.active].find((component) => component.primitiveId === id);
      const component = {
        // Like EasyEDA: every loaded page when asked, and the other page happens to come first.
        getAll: vi.fn(async (_type?: unknown, allSchematicPages?: boolean) =>
          allSchematicPages ? [...pages.ethernet, ...pages.usbC] : pages[state.active]
        ),
        modify: vi.fn(async (id: string, props: Record<string, unknown>) => {
          Object.assign(onActivePage(id) ?? {}, props);
        }),
        delete: vi.fn(async (ids: string[]) => {
          pages[state.active] = pages[state.active].filter((item) => !ids.includes(item.primitiveId));
        })
      };
      const api = () => ({
        dmt_SelectControl: {
          getCurrentDocumentInfo: vi.fn(async () => ({ uuid: "sch-doc-1", name: "PlantDock", documentType: 1 }))
        },
        sch_PrimitiveComponent: component
      });
      const apply = async (prep: Record<string, unknown>) =>
        (await createActionHandlers(api, new DrcRules(api)).confirmedAction({
          action: "mutation",
          confirmation: prep.confirmation,
          params: { mutationId: prep.mutationId }
        })) as any;
      return { pages, state, component, api, apply };
    }

    it("resolves a shared id to the component on the active page", async () => {
      const { api, state } = twoPageSchematic();

      expect(await findComponentInSchematic(api, "e156")).toMatchObject({ designator: "C32", value: "100nF" });
      expect(await findComponentInSchematic(api, "c32")).toMatchObject({ primitiveId: "e156", x: 100 });

      state.active = "ethernet";
      expect((await findComponentInSchematic(api, "e156")).raw).toMatchObject({ name: "CGND" });
    });

    it("prefers a primitive id over a designator with the same text", async () => {
      const api = () => ({
        sch_PrimitiveComponent: {
          getAll: vi.fn(async () => [
            { primitiveId: "e1", designator: "e2", x: 1, y: 1 },
            { primitiveId: "e2", designator: "R2", x: 2, y: 2 }
          ])
        }
      });

      expect((await findComponentInSchematic(api, "e2")).designator).toBe("R2");
    });

    it("updates the active-page component and reads it back, not the other page's primitive", async () => {
      const { api, apply, pages, component } = twoPageSchematic();

      const prep = await prepareSchematicComponentMutation(api, { action: "update", component: "C32", value: "1uF" });
      expect(prep.preview).toMatchObject({ before: { designator: "C32", value: "100nF" } });

      const res = await apply(prep);

      expect(res.status).toBe("applied");
      expect(res.after).toMatchObject({ primitiveId: "e156", designator: "C32", properties: { value: "1uF" } });
      expect(component.modify).toHaveBeenCalledWith("e156", { value: "1uF" });
      expect(pages.usbC[0].value).toBe("1uF");
      expect(pages.ethernet[0]).toEqual({
        primitiveId: "e156",
        designator: "",
        name: "CGND",
        componentType: "netflag",
        x: 900,
        y: 900
      });
    });

    it("moves the active-page component and verifies its own position", async () => {
      const { api, apply, pages } = twoPageSchematic();

      const res = await apply(
        await prepareSchematicComponentMutation(api, { action: "move", component: "e156", dx: 10, dy: 0 })
      );

      expect(res.status).toBe("applied");
      expect(res.after).toMatchObject({ designator: "C32", x: 110, y: 200, verified: true });
      expect(pages.ethernet[0]).toMatchObject({ x: 900, y: 900 });
    });

    it("verifies a delete although another page still has a primitive with that id", async () => {
      const { api, apply, pages } = twoPageSchematic();

      const res = await apply(await prepareSchematicComponentMutation(api, { action: "delete", component: "C32" }));

      expect(res.status).toBe("applied");
      expect(res.after).toMatchObject({ primitiveId: "e156", designator: "C32", deleted: true, verified: true });
      expect(pages.usbC).toHaveLength(0);
      expect(pages.ethernet).toHaveLength(2);
    });

    it("refuses a component whose designator is only on another page", async () => {
      const { api } = twoPageSchematic();

      const lookup = findComponentInSchematic(api, "U7");
      await expect(lookup).rejects.toMatchObject({ code: "component_on_other_page" });
      await expect(lookup).rejects.toThrow(/"U7" is on another page of this schematic, not on the active page/);

      for (const action of ["move", "update", "delete"]) {
        await expect(
          prepareSchematicComponentMutation(api, { action, component: "U7", dx: 1, dy: 1, value: "x" })
        ).rejects.toMatchObject({ code: "component_on_other_page" });
      }
    });

    it("says that an id found only on another page can be a different object", async () => {
      const { api } = twoPageSchematic();

      const lookup = findComponentInSchematic(api, "e200");
      await expect(lookup).rejects.toMatchObject({ code: "component_on_other_page" });
      await expect(lookup).rejects.toThrow(/primitive ids are only unique within one page/);
      await expect(findComponentInSchematic(api, "R404")).rejects.toMatchObject({ code: "component_not_found" });
    });

    it("blocks the write as stale when the previewed component left the active page", async () => {
      const { api, apply, pages, component } = twoPageSchematic();
      const prep = await prepareSchematicComponentMutation(api, { action: "update", component: "C32", value: "1uF" });

      pages.usbC = [];

      await expect(apply(prep)).rejects.toMatchObject({ code: "stale_mutation" });
      expect(component.modify).not.toHaveBeenCalled();
      expect(pages.ethernet[0].value).toBeUndefined();
    });

    it("fails the readback when the written component is not on the active page", async () => {
      const { api, pages, component } = twoPageSchematic();
      const prep = await prepareSchematicComponentMutation(api, { action: "update", component: "C32", value: "1uF" });
      component.modify.mockImplementationOnce(async () => {
        pages.usbC = [];
      });

      await expect(
        executeSchematicComponentMutation(extensionMutations.get(String(prep.mutationId)), api)
      ).rejects.toMatchObject({ code: "readback_verification_failed" });
    });
  });
});
