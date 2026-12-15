import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBridgeConnection, WS_ID } from "./connection.js";
import { ACTIVE_INSTANCE_KEY } from "./instance.js";

describe("Extension BridgeConnection", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("registers websocket and transitions through connection lifecycle", async () => {
    let _registeredOnMessage: ((event: MessageEvent<string>) => Promise<void>) | undefined;
    let registeredOnOpen: (() => Promise<void>) | undefined;
    const sentMessages: string[] = [];

    const mockApi = {
      sys_WebSocket: {
        register: vi.fn((_id: string, _uri: string, onMsg: any, onOpen: any) => {
          _registeredOnMessage = onMsg;
          registeredOnOpen = onOpen;
        }),
        send: vi.fn((_id: string, data: string) => {
          sentMessages.push(data);
        })
      },
      sys_Dialog: {
        showInformationMessage: vi.fn()
      },
      dmt_SelectControl: {
        getCurrentDocumentInfo: vi.fn(async () => ({ uuid: "doc-1", name: "Board.pcb", documentType: 3 }))
      }
    };

    let connectionChangedCalled = false;
    const conn = createBridgeConnection({
      api: () => mockApi,
      bridgeConfig: {
        host: "127.0.0.1",
        port: 8765,
        openTimeoutMs: 2000,
        heartbeatIntervalMs: 10000,
        reconnectDelayMs: [0, 1000, 2000]
      },
      onMessage: async () => {},
      getCapabilities: () => ({ drcCheck: true }),
      onConnectionChanged: () => {
        connectionChangedCalled = true;
      }
    });

    expect(conn.getState().phase).toBe("idle");

    await conn.ensureConnected({ reason: "test", manual: false });
    expect(conn.getState().phase).toBe("connecting");
    expect(mockApi.sys_WebSocket.register).toHaveBeenCalledWith(
      WS_ID,
      "ws://127.0.0.1:8765",
      expect.any(Function),
      expect.any(Function)
    );

    // Trigger onOpen
    await registeredOnOpen?.();
    expect(conn.getState().phase).toBe("connected");
    expect(connectionChangedCalled).toBe(true);
    expect(sentMessages.length).toBeGreaterThan(0);

    const hello = JSON.parse(sentMessages[0]);
    expect(hello.kind).toBe("hello");
    expect(hello.capabilities).toEqual({ drcCheck: true });
    expect(hello.status.connected).toBe(true);
  });

  it("handles open timeout and schedules reconnection", async () => {
    const mockApi = {
      sys_WebSocket: {
        register: vi.fn(),
        send: vi.fn()
      },
      sys_Dialog: {
        showInformationMessage: vi.fn()
      }
    };

    const conn = createBridgeConnection({
      api: () => mockApi,
      bridgeConfig: {
        host: "127.0.0.1",
        port: 8765,
        openTimeoutMs: 1500,
        heartbeatIntervalMs: 10000,
        reconnectDelayMs: [0, 1000]
      },
      onMessage: async () => {},
      getCapabilities: () => ({})
    });

    await conn.ensureConnected({ reason: "timeout-test", manual: false });
    expect(conn.getState().phase).toBe("connecting");

    // Advance past timeout
    vi.advanceTimersByTime(1600);

    // After failure with retry left:
    expect(conn.getState().phase).toBe("idle");
    expect(conn.getState().lastError?.code).toBe("bridge_open_timeout");
  });
  describe("several extension instances on one EasyEDA socket", () => {
    function makeApi() {
      const storage = new Map<string, unknown>();
      const order: string[] = [];
      const sent: Array<Record<string, any>> = [];
      let onOpen: (() => Promise<void>) | undefined;
      const api = {
        sys_WebSocket: {
          close: vi.fn(() => order.push("close")),
          register: vi.fn((_id: string, _uri: string, _onMsg: unknown, open: () => Promise<void>) => {
            order.push("register");
            onOpen = open;
          }),
          send: vi.fn((_id: string, data: string) => sent.push(JSON.parse(data)))
        },
        sys_Storage: {
          getExtensionUserConfig: vi.fn((key: string) => storage.get(key)),
          setExtensionUserConfig: vi.fn(async (key: string, value: unknown) => {
            storage.set(key, value);
            return true;
          })
        },
        sys_Dialog: { showInformationMessage: vi.fn() },
        dmt_SelectControl: { getCurrentDocumentInfo: vi.fn(async () => ({ uuid: "doc-1", documentType: 3 })) }
      };
      return { api, storage, order, sent, open: () => onOpen?.() };
    }

    const config = {
      host: "127.0.0.1",
      port: 8765,
      openTimeoutMs: 2000,
      heartbeatIntervalMs: 1000,
      reconnectDelayMs: [0, 1000]
    };

    it("claims the bridge, closes the shared socket before registering and says hello with its id", async () => {
      const env = makeApi();
      const conn = createBridgeConnection({
        api: () => env.api,
        bridgeConfig: config,
        onMessage: async () => {},
        getCapabilities: () => ({}),
        instanceId: "inst-new"
      });

      await conn.ensureConnected({ reason: "activation", manual: false });
      await env.open();

      expect(env.order).toEqual(["close", "register"]);
      expect(env.api.sys_WebSocket.close).toHaveBeenCalledWith(WS_ID, 1000, expect.stringContaining("inst-new"));
      expect(env.storage.get(ACTIVE_INSTANCE_KEY)).toMatchObject({ instanceId: "inst-new" });
      expect(env.sent[0]).toMatchObject({ kind: "hello", instanceId: "inst-new", status: { instanceId: "inst-new" } });
      expect(conn.acceptsCall()).toBe(true);
      expect(conn.acceptsCall("inst-new")).toBe(true);
      expect(conn.acceptsCall("inst-other")).toBe(false);
    });

    it("retires when a newer instance claims the bridge: no heartbeat, no answers, no reconnect", async () => {
      const env = makeApi();
      const conn = createBridgeConnection({
        api: () => env.api,
        bridgeConfig: config,
        onMessage: async () => {},
        getCapabilities: () => ({}),
        instanceId: "inst-old"
      });
      await conn.ensureConnected({ reason: "activation", manual: false });
      await env.open();
      await vi.advanceTimersByTimeAsync(1000);
      const statusBefore = env.sent.filter((m) => m.kind === "status").length;
      expect(statusBefore).toBe(1);

      env.storage.set(ACTIVE_INSTANCE_KEY, { instanceId: "inst-new", version: "0.5.4", claimedAt: "now" });
      await vi.advanceTimersByTimeAsync(3000);

      expect(env.sent.filter((m) => m.kind === "status").length).toBe(statusBefore);
      expect(conn.getState().retired).toBe(true);
      expect(conn.getState().supersededBy?.instanceId).toBe("inst-new");
      expect(conn.acceptsCall()).toBe(false);
      // The server still names this instance as current (the newer one never said hello): answer.
      expect(conn.acceptsCall("inst-old")).toBe(true);

      env.order.length = 0;
      await conn.ensureConnected({ reason: "retry", manual: false });
      expect(env.order).toEqual([]);

      // Reconnect from the menu takes the bridge back.
      conn.reconnect();
      await Promise.resolve();
      expect(env.order).toEqual(["close", "register"]);
      expect(conn.getState().retired).toBe(false);
    });

    it("keeps working when EasyEDA has no extension storage", async () => {
      const env = makeApi();
      const api = { ...env.api, sys_Storage: undefined };
      const conn = createBridgeConnection({
        api: () => api,
        bridgeConfig: config,
        onMessage: async () => {},
        getCapabilities: () => ({}),
        instanceId: "inst-a"
      });
      await conn.ensureConnected({ reason: "activation", manual: false });
      await env.open();
      await vi.advanceTimersByTimeAsync(2500);

      expect(conn.getState().retired).toBe(false);
      expect(env.sent.filter((m) => m.kind === "status").length).toBe(2);
      expect(conn.acceptsCall()).toBe(true);
    });
  });
});
