import { describe, expect, it } from "vitest";
import { createDispatcher } from "./dispatcher.js";

describe("Extension RPC Dispatcher", () => {
  it("dispatches valid call message to matching handler and sends result", async () => {
    const sent: unknown[] = [];
    const handlers = {
      testMethod: async (params: Record<string, any>) => ({ echo: params.value * 2 })
    };
    const dispatch = createDispatcher(handlers, (msg) => sent.push(msg));

    await dispatch(
      JSON.stringify({
        kind: "call",
        requestId: "req-1",
        method: "testMethod",
        params: { value: 21 }
      })
    );

    expect(sent).toEqual([
      {
        kind: "result",
        requestId: "req-1",
        result: { echo: 42 }
      }
    ]);
  });

  it("handles unknown method with structured error message", async () => {
    const sent: unknown[] = [];
    const dispatch = createDispatcher({}, (msg) => sent.push(msg));

    await dispatch(
      JSON.stringify({
        kind: "call",
        requestId: "req-2",
        method: "missingMethod",
        params: {}
      })
    );

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      kind: "error",
      requestId: "req-2",
      error: {
        code: "unknown_method"
      }
    });
  });

  it("safely ignores malformed or non-call messages", async () => {
    const sent: unknown[] = [];
    const dispatch = createDispatcher({}, (msg) => sent.push(msg));

    await dispatch("not json");
    await dispatch("null");
    await dispatch("[]");
    await dispatch(JSON.stringify({ kind: "ping" }));
    await dispatch(JSON.stringify({ kind: "call" })); // missing requestId / method

    expect(sent).toEqual([]);
  });
  it("tags results with the answering instance and skips calls for another instance", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const dispatch = createDispatcher({ ping: async () => "pong" }, (msg) => sent.push(msg), {
      instanceId: "inst-a",
      extensionVersion: "0.5.4",
      acceptsCall: (message) => !message.targetInstanceId || message.targetInstanceId === "inst-a"
    });

    await dispatch(JSON.stringify({ kind: "call", requestId: "r1", method: "ping", targetInstanceId: "inst-b" }));
    expect(sent).toEqual([]);

    await dispatch(JSON.stringify({ kind: "call", requestId: "r2", method: "ping", targetInstanceId: "inst-a" }));
    await dispatch(JSON.stringify({ kind: "call", requestId: "r3", method: "missing" }));
    expect(sent).toEqual([
      { kind: "result", requestId: "r2", result: "pong", instanceId: "inst-a", extensionVersion: "0.5.4" },
      expect.objectContaining({ kind: "error", requestId: "r3", instanceId: "inst-a", extensionVersion: "0.5.4" })
    ]);
  });

  it("rejects prototype methods and invalid parameter payloads", async () => {
    const sent: any[] = [];
    const dispatch = createDispatcher({ valid: () => true }, (msg) => sent.push(msg));
    await dispatch(JSON.stringify({ kind: "call", requestId: "1", method: "toString" }));
    await dispatch(JSON.stringify({ kind: "call", requestId: "2", method: "valid", params: [] }));
    expect(sent[0].error.code).toBe("unknown_method");
    expect(sent[1].error.code).toBe("invalid_parameters");
  });
});
