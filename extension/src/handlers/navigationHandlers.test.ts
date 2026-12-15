import { describe, expect, it, vi } from "vitest";
import { createNavigationHandlers, REGION_FILL_RATIO, zoomToRegion } from "./navigationHandlers.js";

/**
 * A PCB camera that behaves like EasyEDA Pro 4.1.101 (`pcbZoomTo` + `xk` camera):
 * x/y arrive in mil and are stored as canvas units (mil / 10, no Y flip), the scale
 * is screen pixels per canvas unit, and the visible box comes back in canvas units
 * (or in mil with `returnsMil`, as the API docs describe it).
 */
function pcbCamera(options: { width?: number; height?: number; returnsMil?: boolean } = {}) {
  const width = options.width ?? 1920;
  const height = options.height ?? 1080;
  const state = { x: 0, y: 0, scale: 1 };
  const zoomTo = vi.fn(async (x: number, y: number, scaleRatio: number, _tabId?: string) => {
    state.x = x / 10;
    state.y = y / 10;
    state.scale = Math.max(scaleRatio, 1e-5);
    const halfW = width / 2 / state.scale;
    const halfH = height / 2 / state.scale;
    const unit = options.returnsMil ? 10 : 1;
    return {
      left: (state.x - halfW) * unit,
      right: (state.x + halfW) * unit,
      top: (state.y + halfH) * unit,
      bottom: (state.y - halfH) * unit
    };
  });
  /** The visible box in mil, as the user sees it. */
  const viewMil = () => {
    const halfW = width / 2 / state.scale;
    const halfH = height / 2 / state.scale;
    return {
      left: (state.x - halfW) * 10,
      right: (state.x + halfW) * 10,
      top: (state.y + halfH) * 10,
      bottom: (state.y - halfH) * 10
    };
  };
  return { zoomTo, state, viewMil };
}

function mockEda(options: {
  documentType?: number | null;
  zoomTo?: ReturnType<typeof vi.fn> | null;
  zoomToRegion?: ReturnType<typeof vi.fn>;
  navigateToRegion?: ReturnType<typeof vi.fn> | null;
}) {
  const camera = pcbCamera();
  const zoomTo = options.zoomTo === undefined ? camera.zoomTo : options.zoomTo;
  const navigateToRegion =
    options.navigateToRegion === undefined ? vi.fn(async () => true) : options.navigateToRegion;
  const zoomToRegionFn = options.zoomToRegion ?? vi.fn(async () => true);
  const documentType = options.documentType === undefined ? 3 : options.documentType;
  const eda: Record<string, any> = {
    dmt_SelectControl: {
      getCurrentDocumentInfo: vi.fn(async () =>
        documentType === null ? undefined : { documentType, uuid: "doc-1", tabId: "tab-pcb-1" }
      )
    },
    dmt_EditorControl: {
      zoomToRegion: zoomToRegionFn,
      ...(zoomTo ? { zoomTo } : {})
    },
    pcb_Document: {
      navigateToCoordinates: vi.fn(async () => true),
      zoomToBoardOutline: vi.fn(async () => true),
      ...(navigateToRegion ? { navigateToRegion } : {})
    }
  };
  // A null zoomTo means "host without zoomTo"; hand back an uncalled spy so tests can assert on it.
  return { eda, camera, zoomTo: zoomTo ?? vi.fn(), navigateToRegion, zoomToRegion: zoomToRegionFn };
}

// The U25 12V pour outline on Inner3: same frame as tracks, Y negative.
const POUR = { left: 1000, right: 1300, top: -2365.3, bottom: -2975 };

describe("navigation handlers - region zoom", () => {
  it("fills the PCB view with the region through zoomTo instead of only panning", async () => {
    const { eda, camera, zoomTo, navigateToRegion, zoomToRegion: hostZoomToRegion } = mockEda({});
    const handlers = createNavigationHandlers(() => eda, vi.fn());

    const result = (await handlers.navigateRegion(POUR)) as Record<string, any>;

    expect(navigateToRegion).not.toHaveBeenCalled();
    expect(hostZoomToRegion).not.toHaveBeenCalled();
    expect(zoomTo).toHaveBeenCalledTimes(2);
    const cx = 1150;
    const cy = (-2365.3 + -2975) / 2;
    expect(zoomTo.mock.calls[0]).toEqual([cx, cy, 1, "tab-pcb-1"]);
    expect(zoomTo.mock.calls[1][0]).toBe(cx);
    expect(zoomTo.mock.calls[1][1]).toBe(cy);
    expect(zoomTo.mock.calls[1][3]).toBe("tab-pcb-1");

    // At scale 1 the view is 1920 x 1080 canvas units = 19200 x 10800 mil. The pour is
    // 300 x 609.7 mil, so the height limits: 0.9 * 10800 / 609.7.
    const expectedScale = (REGION_FILL_RATIO * 10800) / 609.7;
    expect(result.navigated).toBe(true);
    expect(result.zoomed).toBe(true);
    expect(result.mode).toBe("region");
    expect(result.zoom.method).toBe("zoomTo");
    expect(result.zoom.scaleRatio).toBeCloseTo(expectedScale, 6);
    expect(result.zoom.pixelsPerMil).toBeCloseTo(expectedScale / 10, 6);
    expect(result.zoom.fillRatio).toBe(REGION_FILL_RATIO);
    expect(result.zoom.documentType).toBe(3);
    expect(result.zoom.warnings).toBeUndefined();

    // The camera now shows the pour with a 10 % margin on its limiting side, not the board.
    const view = camera.viewMil();
    expect(view.top - view.bottom).toBeCloseTo(609.7 / REGION_FILL_RATIO, 6);
    expect(view.left).toBeLessThan(POUR.left);
    expect(view.right).toBeGreaterThan(POUR.right);
    expect(view.top).toBeGreaterThan(POUR.top);
    expect(view.bottom).toBeLessThan(POUR.bottom);

    // The reported viewport is in mil, PCB frame (top = larger Y).
    expect(result.zoom.viewport.left).toBeCloseTo(view.left, 6);
    expect(result.zoom.viewport.right).toBeCloseTo(view.right, 6);
    expect(result.zoom.viewport.top).toBeCloseTo(view.top, 6);
    expect(result.zoom.viewport.bottom).toBeCloseTo(view.bottom, 6);
    expect(result.zoom.region).toEqual(POUR);
    expect(result.region).toEqual(POUR);
  });

  it("does not depend on the order of left/right and top/bottom", async () => {
    const a = mockEda({});
    const b = mockEda({});
    await zoomToRegion(() => a.eda, POUR.left, POUR.right, POUR.top, POUR.bottom);
    await zoomToRegion(() => b.eda, POUR.right, POUR.left, POUR.bottom, POUR.top);
    expect(b.zoomTo.mock.calls).toEqual(a.zoomTo.mock.calls);
  });

  it("lets the width limit the zoom for a wide region", async () => {
    const { eda, camera } = mockEda({});
    const result = await zoomToRegion(() => eda, 0, 4000, -100, -300);
    expect(result.scaleRatio).toBeCloseTo((REGION_FILL_RATIO * 19200) / 4000, 6);
    const view = camera.viewMil();
    expect(view.right - view.left).toBeCloseTo(4000 / REGION_FILL_RATIO, 6);
  });

  it("gives the same zoom when the host returns the viewport in mil, as the docs say", async () => {
    const milCamera = pcbCamera({ returnsMil: true });
    const { eda } = mockEda({ zoomTo: milCamera.zoomTo });
    const canvas = mockEda({});

    const result = await zoomToRegion(() => eda, POUR.left, POUR.right, POUR.top, POUR.bottom);
    const reference = await zoomToRegion(() => canvas.eda, POUR.left, POUR.right, POUR.top, POUR.bottom);

    expect(result.scaleRatio).toBeCloseTo(reference.scaleRatio!, 9);
    expect(result.viewport!.top).toBeCloseTo(reference.viewport!.top, 6);
    expect(result.viewport!.left).toBeCloseTo(reference.viewport!.left, 6);
  });

  it("zooms a point or line region to a finite scale", async () => {
    const { eda } = mockEda({});
    const result = await zoomToRegion(() => eda, 500, 500, -800, -800);
    // A 10 mil minimum span: 0.9 * min(19200, 10800) / 10.
    expect(result.scaleRatio).toBeCloseTo((REGION_FILL_RATIO * 10800) / 10, 6);
    expect(Number.isFinite(result.scaleRatio)).toBe(true);
  });

  it("clamps the zoom to the PCB camera's maximum scale", async () => {
    const { eda, zoomTo } = mockEda({ zoomTo: pcbCamera({ width: 192000, height: 108000 }).zoomTo });
    const result = await zoomToRegion(() => eda, 500, 501, -800, -801);
    expect(result.scaleRatio).toBe(1000);
    expect(zoomTo.mock.calls[1][2]).toBe(1000);
    expect(result.warnings?.[0]).toMatch(/outside the PCB camera range/);
  });

  it("fits a footprint tab with the camera as well", async () => {
    const { eda, zoomTo } = mockEda({ documentType: 4 });
    const result = await zoomToRegion(() => eda, -50, 50, 30, -30);
    expect(result.method).toBe("zoomTo");
    expect(result.zoomed).toBe(true);
    expect(zoomTo).toHaveBeenCalledTimes(2);
  });

  it("assumes a PCB and says so when the document type is unknown", async () => {
    const { eda, zoomTo } = mockEda({ documentType: null });
    const result = await zoomToRegion(() => eda, POUR.left, POUR.right, POUR.top, POUR.bottom);
    expect(result.zoomed).toBe(true);
    expect(result.tabId).toBeUndefined();
    expect(zoomTo.mock.calls[0]).toHaveLength(3);
    expect(result.warnings?.[0]).toMatch(/document type is unknown/);
  });

  it("uses dmt_EditorControl.zoomToRegion with the original arguments on a schematic", async () => {
    const { eda, zoomTo, zoomToRegion: hostZoomToRegion, navigateToRegion } = mockEda({ documentType: 1 });
    const handlers = createNavigationHandlers(() => eda, vi.fn());

    const result = (await handlers.navigateRegion({ left: 100, right: 400, top: 50, bottom: 300 })) as Record<
      string,
      any
    >;

    expect(hostZoomToRegion).toHaveBeenCalledWith(100, 400, 50, 300);
    expect(zoomTo).not.toHaveBeenCalled();
    expect(navigateToRegion).not.toHaveBeenCalled();
    expect(result.zoom.method).toBe("zoomToRegion");
    expect(result.zoomed).toBe(true);
  });

  it("falls back to a pan and reports zoomed: false when zoomTo returns no viewport", async () => {
    const { eda, navigateToRegion } = mockEda({ zoomTo: vi.fn(async () => false) });
    const handlers = createNavigationHandlers(() => eda, vi.fn());

    const result = (await handlers.navigateRegion(POUR)) as Record<string, any>;

    expect(navigateToRegion).toHaveBeenCalledWith(1000, 1300, -2365.3, -2975);
    expect(result.navigated).toBe(true);
    expect(result.zoomed).toBe(false);
    expect(result.zoom.method).toBe("navigateToRegion");
    expect(result.zoom.panned).toBe(true);
    expect(result.zoom.warnings).toEqual([
      expect.stringMatching(/zoomTo returned no viewport/),
      expect.stringMatching(/does not zoom/)
    ]);
  });

  it("never calls the PCB zoomToRegion, which fits the whole design in EasyEDA 4.1.101", async () => {
    const { eda, zoomToRegion: hostZoomToRegion } = mockEda({ zoomTo: null });
    const result = await zoomToRegion(() => eda, POUR.left, POUR.right, POUR.top, POUR.bottom);
    expect(hostZoomToRegion).not.toHaveBeenCalled();
    expect(result.method).toBe("navigateToRegion");
    expect(result.zoomed).toBe(false);
  });

  it("reports navigated: false when the pan-only fallback fails", async () => {
    const { eda } = mockEda({ zoomTo: null, navigateToRegion: vi.fn(async () => false) });
    const handlers = createNavigationHandlers(() => eda, vi.fn());
    const result = (await handlers.navigateRegion(POUR)) as Record<string, any>;
    expect(result.navigated).toBe(false);
    expect(result.zoom.panned).toBe(false);
  });

  it("throws when no zoom or pan API exists", async () => {
    const { eda } = mockEda({ zoomTo: null, navigateToRegion: null });
    await expect(zoomToRegion(() => eda, 0, 10, 10, 0)).rejects.toMatchObject({ code: "api_unavailable" });
  });

  it("rejects an incomplete region", async () => {
    const { eda } = mockEda({});
    const handlers = createNavigationHandlers(() => eda, vi.fn());
    await expect(handlers.navigateRegion({ left: 0, right: 10, top: 5 })).rejects.toMatchObject({
      code: "invalid_region"
    });
  });
});

describe("navigation handlers - component", () => {
  it("zooms to the component's bounding box and returns the zoom", async () => {
    const { eda, zoomTo } = mockEda({});
    eda.pcb_Primitive = {
      getPrimitivesBBox: vi.fn(async () => ({ minX: 900, maxX: 960, minY: -2040, maxY: -1980 }))
    };
    const findComponent = vi.fn(async () => ({
      matches: [{ source: "pcb", component: { primitiveId: "comp-u25", designator: "U25" } }]
    }));
    const handlers = createNavigationHandlers(() => eda, findComponent);

    const result = (await handlers.navigateComponent({ query: "U25" })) as Record<string, any>;

    expect(eda.pcb_Primitive.getPrimitivesBBox).toHaveBeenCalledWith(["comp-u25"]);
    expect(zoomTo).toHaveBeenCalledTimes(2);
    expect(zoomTo.mock.calls[1].slice(0, 2)).toEqual([930, -2010]);
    expect(result.navigated).toBe(true);
    expect(result.zoom.zoomed).toBe(true);
    expect(result.zoom.region).toEqual({ left: 900, right: 960, top: -1980, bottom: -2040 });
  });
});
