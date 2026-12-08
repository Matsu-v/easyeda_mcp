import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { EasyEdaBridge } from "./EasyEdaBridge.js";
import { BridgeProtocolCompatibilityError, BridgeRpcError, BridgeUnavailableError } from "./errors.js";

const bridges: EasyEdaBridge[] = [];

afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.stop()));
});

describe("EasyEdaBridge", () => {
  it("reports disconnected status before an extension connects", async () => {
    const bridge = await startBridge();

    expect(bridge.getStatus().connected).toBe(false);
    await expect(bridge.call("getContext")).rejects.toBeInstanceOf(BridgeUnavailableError);
  });

  it("stays up and retries when the port is already in use, then takes over once it frees", async () => {
    const first = await startBridge();
    const port = Number(new URL(first.endpoint).port);
    const quiet = { error: () => undefined, warn: () => undefined, info: () => undefined };
    const second = new EasyEdaBridge({ host: "127.0.0.1", port, retryMs: 50, logger: quiet });
    bridges.push(second);

    await expect(second.start()).resolves.toBeUndefined();
    expect(second.getStatus().connectionState).toBe("port-in-use");
    await expect(second.call("getContext")).rejects.toThrow(/already in use/);

    await first.stop();
    bridges.splice(bridges.indexOf(first), 1);
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(second.getStatus().connectionState).toBe("disconnected");
    const client = await connectClient(second.endpoint);
    client.close();
  });

  it("round-trips RPC calls through a WebSocket extension client", async () => {
    const bridge = await startBridge();
    const client = await connectClient(bridge.endpoint);
    client.on("message", (data) => {
      const message = JSON.parse(data.toString());
      client.send(
        JSON.stringify({
          kind: "result",
          requestId: message.requestId,
          result: {
            method: message.method,
            params: message.params
          }
        })
      );
    });

    const result = await bridge.call("findComponent", { query: "U1" });

    expect(result).toEqual({
      method: "findComponent",
      params: { query: "U1" }
    });
    client.close();
  });

  it("updates status from hello messages", async () => {
    const bridge = await startBridge();
    const client = await connectClient(bridge.endpoint);
    client.send(
      JSON.stringify({
        kind: "hello",
        client: "easyeda-pro-extension",
        version: "0.1.0",
        protocolVersion: "0.1.0",
        capabilities: {
          websocket: true,
          pcbDocument: true
        },
        status: {
          documentName: "main pcb"
        }
      })
    );

    await wait(20);

    expect(bridge.getStatus()).toMatchObject({
      connected: true,
      extensionVersion: "0.1.0",
      documentName: "main pcb"
    });
    client.close();
  });

  it("blocks calls when the extension protocol is incompatible", async () => {
    const bridge = await startBridge();
    const client = await connectClient(bridge.endpoint);
    client.send(
      JSON.stringify({
        kind: "hello",
        client: "easyeda-pro-extension",
        version: "0.1.0",
        protocolVersion: "9.9.9",
        capabilities: {
          websocket: true
        }
      })
    );

    await wait(20);

    await expect(bridge.call("getContext")).rejects.toBeInstanceOf(BridgeProtocolCompatibilityError);
    client.close();
  });

  it("turns remote errors into BridgeRpcError", async () => {
    const bridge = await startBridge();
    const client = await connectClient(bridge.endpoint);
    client.on("message", (data) => {
      const message = JSON.parse(data.toString());
      client.send(
        JSON.stringify({
          kind: "error",
          requestId: message.requestId,
          error: {
            code: "api_unavailable",
            message: "missing EasyEDA API"
          }
        })
      );
    });

    await expect(bridge.call("zoomBoard")).rejects.toBeInstanceOf(BridgeRpcError);
    client.close();
  });

  it("allows a newer extension connection to replace the old one", async () => {
    const bridge = await startBridge();
    const oldClient = await connectClient(bridge.endpoint);
    const newClient = await connectClient(bridge.endpoint);
    newClient.on("message", (data) => {
      const message = JSON.parse(data.toString());
      newClient.send(
        JSON.stringify({
          kind: "result",
          requestId: message.requestId,
          result: "new-client"
        })
      );
    });

    await wait(20);

    await expect(bridge.call("getContext")).resolves.toBe("new-client");
    oldClient.close();
    newClient.close();
  });

  it("rejects pending calls when a newer extension connection replaces the old one", async () => {
    const bridge = await startBridge();
    const oldClient = await connectClient(bridge.endpoint);
    const pendingCall = bridge.call("getContext");
    pendingCall.catch(() => undefined);

    await wait(20);
    const newClient = await connectClient(bridge.endpoint);
    newClient.on("message", (data) => {
      const message = JSON.parse(data.toString());
      newClient.send(
        JSON.stringify({
          kind: "result",
          requestId: message.requestId,
          result: "new-client"
        })
      );
    });

    await expect(pendingCall).rejects.toBeInstanceOf(BridgeUnavailableError);
    oldClient.close();
    newClient.close();
  });

  it("routes calls to the instance that said hello last and ignores stale instances on the same socket", async () => {
    const bridge = await startBridge();
    const client = await connectClient(bridge.endpoint);
    const calls: Array<Record<string, unknown>> = [];
    client.on("message", (data) => {
      const message = JSON.parse(data.toString());
      calls.push(message);
      // An old instance (no id, like extension 0.5.3 and earlier) answers first; the current one answers next.
      client.send(JSON.stringify({ kind: "result", requestId: message.requestId, result: "stale" }));
      client.send(
        JSON.stringify({
          kind: "result",
          requestId: message.requestId,
          result: "fresh",
          instanceId: "inst-new",
          extensionVersion: "0.5.4"
        })
      );
    });
    client.send(
      JSON.stringify({
        kind: "hello",
        client: "easyeda-pro-extension",
        version: "0.5.4",
        protocolVersion: "0.1.0",
        instanceId: "inst-new",
        capabilities: {}
      })
    );
    await wait(20);

    const result = await bridge.call("runDrc", {});

    expect(result).toBe("fresh");
    expect(calls[0]?.targetInstanceId).toBe("inst-new");
    expect(bridge.getStatus().lastResponder).toMatchObject({
      method: "runDrc",
      instanceId: "inst-new",
      extensionVersion: "0.5.4"
    });

    // A heartbeat from the old instance must not overwrite the reported version.
    client.send(JSON.stringify({ kind: "status", status: { extensionVersion: "0.5.2", protocolVersion: "0.1.0" } }));
    await wait(20);
    expect(bridge.getStatus()).toMatchObject({ extensionVersion: "0.5.4", instanceId: "inst-new" });
    client.close();
  });

  it("explains a timeout when only a stale instance answered", async () => {
    const bridge = await startBridge();
    const client = await connectClient(bridge.endpoint);
    client.on("message", (data) => {
      const message = JSON.parse(data.toString());
      client.send(
        JSON.stringify({ kind: "result", requestId: message.requestId, result: "stale", extensionVersion: "0.5.2" })
      );
    });
    client.send(
      JSON.stringify({
        kind: "hello",
        client: "easyeda-pro-extension",
        version: "0.5.4",
        protocolVersion: "0.1.0",
        instanceId: "inst-new",
        capabilities: {}
      })
    );
    await wait(20);

    const error = await bridge.call("runDrc", {}, 150).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(BridgeUnavailableError);
    expect((error as Error).message).toContain("stale EasyEDA Pro extension instance (version 0.5.2)");
    client.close();
  });

  it("keeps accepting answers without an instance id from extensions that send none", async () => {
    const bridge = await startBridge();
    const client = await connectClient(bridge.endpoint);
    client.on("message", (data) => {
      const message = JSON.parse(data.toString());
      expect(message.targetInstanceId).toBeUndefined();
      client.send(JSON.stringify({ kind: "result", requestId: message.requestId, result: "ok" }));
    });
    client.send(
      JSON.stringify({
        kind: "hello",
        client: "easyeda-pro-extension",
        version: "0.5.3",
        protocolVersion: "0.1.0",
        capabilities: {}
      })
    );
    await wait(20);

    await expect(bridge.call("getContext", {})).resolves.toBe("ok");
    client.close();
  });

  it("falls back to default host and port when env vars are blank strings", () => {
    const prevHost = process.env.EASYEDA_MCP_WS_HOST;
    const prevPort = process.env.EASYEDA_MCP_WS_PORT;
    try {
      process.env.EASYEDA_MCP_WS_HOST = "   ";
      process.env.EASYEDA_MCP_WS_PORT = "";
      const bridge = new EasyEdaBridge();
      expect(bridge.endpoint).toBe("ws://127.0.0.1:8765");
    } finally {
      if (prevHost === undefined) delete process.env.EASYEDA_MCP_WS_HOST;
      else process.env.EASYEDA_MCP_WS_HOST = prevHost;
      if (prevPort === undefined) delete process.env.EASYEDA_MCP_WS_PORT;
      else process.env.EASYEDA_MCP_WS_PORT = prevPort;
    }
  });
});

async function startBridge(): Promise<EasyEdaBridge> {
  const bridge = new EasyEdaBridge({
    port: 0,
    logger: {
      error: () => undefined,
      warn: () => undefined,
      info: () => undefined
    }
  });
  await bridge.start();
  bridges.push(bridge);
  return bridge;
}

async function connectClient(endpoint: string): Promise<WebSocket> {
  const client = new WebSocket(endpoint);
  await new Promise<void>((resolve, reject) => {
    client.once("open", resolve);
    client.once("error", reject);
  });
  return client;
}

async function wait(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
