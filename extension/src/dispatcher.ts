import type { BridgeCallMessage, BridgeErrorMessage, BridgeResultMessage } from "../../src/protocol/messages.js";
import { apiError, log, normalizeError } from "./helpers.js";
import type { RpcHandler } from "./types.js";

export interface DispatcherOptions {
  /** Added to every result and error so the server can tell which extension instance answered. */
  instanceId?: string;
  extensionVersion?: string;
  /** Returns `false` for calls another extension instance should answer; those get no reply. */
  acceptsCall?: (message: BridgeCallMessage) => boolean;
}

export function createDispatcher(
  handlers: Record<string, RpcHandler>,
  send: (message: Record<string, unknown>) => void,
  options: DispatcherOptions = {}
): (raw: string) => Promise<void> {
  const origin = {
    ...(options.instanceId ? { instanceId: options.instanceId } : {}),
    ...(options.extensionVersion ? { extensionVersion: options.extensionVersion } : {})
  };

  return async function handleMessage(raw: string): Promise<void> {
    let message: BridgeCallMessage;
    try {
      message = JSON.parse(raw) as BridgeCallMessage;
    } catch (error) {
      log("warn", "Ignored malformed MCP bridge message", error);
      return;
    }

    if (message.kind !== "call" || !message.requestId || !message.method) {
      return;
    }

    if (options.acceptsCall && !options.acceptsCall(message)) {
      log("warn", `Ignored MCP bridge call ${message.method}: another extension instance owns the bridge.`);
      return;
    }

    try {
      const handler = handlers[message.method];
      if (!handler) {
        throw apiError("unknown_method", `Unsupported MCP bridge method: ${message.method}`);
      }
      const result = await handler((message.params ?? {}) as Record<string, unknown>);
      send({
        kind: "result",
        requestId: message.requestId,
        result,
        ...origin
      } satisfies BridgeResultMessage);
    } catch (error) {
      send({
        kind: "error",
        requestId: message.requestId,
        error: normalizeError(error),
        ...origin
      } satisfies BridgeErrorMessage);
    }
  };
}
