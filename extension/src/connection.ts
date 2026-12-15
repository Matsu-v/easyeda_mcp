import {
  PROTOCOL_VERSION,
  evaluateProtocolCompatibility,
  type ProtocolCompatibility,
  type BridgeErrorMessage
} from "../../src/protocol/messages.js";
import { EXTENSION_VERSION } from "../../src/version.js";
import { getBridgeUri, type ExtensionBridgeConfig } from "./bridgeConfig.js";
import {
  collectDiagnostics as collectDiagnosticsHelper,
  diagnosticHints,
  isPermissionLikeError
} from "./diagnostics.js";
import { apiError, ensureApi, log, normalizeError, optionalCall, sanitize, showMessage } from "./helpers.js";
import { extractDocumentIdentity } from "./identity.js";
import { claimActiveInstance, createInstanceId, supersedingInstance, type InstanceClaim } from "./instance.js";
import type { EasyEdaApi } from "./types.js";

export const WS_ID = "easyeda-mcp-bridge";

export type ConnectionPhase = "idle" | "connecting" | "connected" | "blocked";

export type ConnectionState = {
  phase: ConnectionPhase;
  attemptIndex: number;
  lastError?: BridgeErrorMessage["error"];
  lastOpenAt?: string;
  lastStatusAt?: string;
  lastHandshakeAt?: string;
  lastAttemptAt?: string;
  connectedOnce: boolean;
  compatibility: ProtocolCompatibility;
  /** Set when a newer instance of this extension took over the bridge; a retired instance stays silent. */
  retired: boolean;
  supersededBy?: InstanceClaim;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  openTimeoutTimer?: ReturnType<typeof setTimeout>;
  heartbeatTimer?: ReturnType<typeof setInterval>;
};

export interface BridgeConnectionOptions {
  api: () => EasyEdaApi;
  bridgeConfig: ExtensionBridgeConfig;
  onMessage: (raw: string) => Promise<void>;
  getCapabilities: () => Record<string, unknown>;
  onConnectionChanged?: () => void;
  /** Id of this extension load; generated when omitted. */
  instanceId?: string;
}

export interface BridgeConnection {
  ensureConnected(options: { reason: string; manual: boolean; resetAttempts?: boolean }): Promise<void>;
  connect(): void;
  reconnect(): void;
  send(message: Record<string, unknown>): void;
  getStatus(): Promise<Record<string, unknown>>;
  emitStatusUpdate(): Promise<void>;
  collectDiagnostics(): Promise<Record<string, unknown>>;
  getState(): Readonly<ConnectionState>;
  getInstanceId(): string;
  /** Whether this instance should answer a call (the server may address one instance explicitly). */
  acceptsCall(targetInstanceId?: string): boolean;
}

export function createBridgeConnection(options: BridgeConnectionOptions): BridgeConnection {
  const { api, bridgeConfig, onMessage, getCapabilities, onConnectionChanged } = options;
  const instanceId = options.instanceId ?? createInstanceId();

  const connectionState: ConnectionState = {
    phase: "idle",
    attemptIndex: 0,
    connectedOnce: false,
    compatibility: evaluateProtocolCompatibility(PROTOCOL_VERSION),
    retired: false
  };

  function clearOpenTimeout(): void {
    if (connectionState.openTimeoutTimer) {
      clearTimeout(connectionState.openTimeoutTimer);
      connectionState.openTimeoutTimer = undefined;
    }
  }

  function resetConnectionTimers(): void {
    clearOpenTimeout();
    if (connectionState.reconnectTimer) {
      clearTimeout(connectionState.reconnectTimer);
      connectionState.reconnectTimer = undefined;
    }
    if (connectionState.heartbeatTimer) {
      clearInterval(connectionState.heartbeatTimer);
      connectionState.heartbeatTimer = undefined;
    }
  }

  // While this instance's own claim is being written, storage may still name the previous instance.
  let claimInFlight: Promise<boolean> | undefined;

  /** Retires this instance when a newer one has claimed the bridge. Returns `true` when retired. */
  function retireIfSuperseded(): boolean {
    if (claimInFlight) return false;
    const newer = supersedingInstance(api(), instanceId);
    if (!newer) return false;
    if (!connectionState.retired) {
      connectionState.retired = true;
      connectionState.supersededBy = newer;
      resetConnectionTimers();
      connectionState.phase = "idle";
      log(
        "warn",
        `EasyEDA MCP Bridge instance ${instanceId} (${EXTENSION_VERSION}) retired: instance ${newer.instanceId} (${newer.version}) took over.`
      );
    }
    return true;
  }

  function send(message: Record<string, unknown>): void {
    ensureApi("sys_WebSocket", "send", api());
    try {
      api().sys_WebSocket.send(WS_ID, JSON.stringify(message));
    } catch (error) {
      handleConnectionFailure(normalizeError(error), {
        manual: false,
        shouldRetry: true
      });
      throw error;
    }
  }

  async function getStatus(): Promise<Record<string, unknown>> {
    const documentInfo = await optionalCall(() => api().dmt_SelectControl?.getCurrentDocumentInfo?.());
    const documentIdentity = extractDocumentIdentity(documentInfo);
    return {
      connected: connectionState.phase === "connected",
      connectionState: connectionState.phase,
      extensionVersion: EXTENSION_VERSION,
      instanceId,
      protocolVersion: PROTOCOL_VERSION,
      compatibility: connectionState.compatibility,
      capabilities: getCapabilities(),
      documentIdentity,
      activeDocumentType: documentIdentity.documentType,
      projectName: documentIdentity.projectName,
      documentName: documentIdentity.documentName,
      message: connectionState.lastError?.message,
      documentInfo: sanitize(documentInfo),
      updatedAt: new Date().toISOString()
    };
  }

  async function emitStatusUpdate(): Promise<void> {
    send({
      kind: "status",
      compatibility: connectionState.compatibility,
      status: await getStatus()
    });
    connectionState.lastStatusAt = new Date().toISOString();
  }

  function startHeartbeat(): void {
    if (connectionState.heartbeatTimer) {
      clearInterval(connectionState.heartbeatTimer);
    }
    connectionState.heartbeatTimer = setInterval(() => {
      if (retireIfSuperseded()) return;
      void emitStatusUpdate().catch((error) => {
        handleConnectionFailure(normalizeError(error), {
          manual: false,
          shouldRetry: true
        });
      });
    }, bridgeConfig.heartbeatIntervalMs);
  }

  function handleConnectionFailure(
    error: BridgeErrorMessage["error"],
    failureOptions: { manual: boolean; shouldRetry: boolean }
  ): void {
    if (connectionState.retired) {
      resetConnectionTimers();
      return;
    }
    onConnectionChanged?.();
    clearOpenTimeout();
    if (connectionState.heartbeatTimer) {
      clearInterval(connectionState.heartbeatTimer);
      connectionState.heartbeatTimer = undefined;
    }

    connectionState.lastError = error;
    connectionState.compatibility = evaluateProtocolCompatibility(PROTOCOL_VERSION);
    connectionState.phase = isPermissionLikeError(error) ? "blocked" : "idle";

    const hasRetryLeft =
      failureOptions.shouldRetry && connectionState.attemptIndex < bridgeConfig.reconnectDelayMs.length - 1;
    if (hasRetryLeft) {
      const nextAttempt = connectionState.attemptIndex + 1;
      const delayMs = bridgeConfig.reconnectDelayMs[nextAttempt];
      connectionState.attemptIndex = nextAttempt;
      connectionState.reconnectTimer = setTimeout(() => {
        connectionState.reconnectTimer = undefined;
        void ensureConnected({
          reason: "retry",
          manual: false
        });
      }, delayMs);
    }

    if (failureOptions.manual || !hasRetryLeft || connectionState.phase === "blocked") {
      showMessage("EasyEDA MCP Bridge", [error.message, "", ...diagnosticHints(error, bridgeConfig)].join("\n"));
    }
  }

  async function startBridge(startOptions: { reason: string; manual: boolean }): Promise<void> {
    if (startOptions.reason === "retry") {
      // A retry never takes the bridge back from a newer instance.
      if (retireIfSuperseded()) return;
    } else {
      // Activation, Connect and Reconnect make this instance the active one.
      connectionState.retired = false;
      connectionState.supersededBy = undefined;
      const claim = claimActiveInstance(api(), instanceId, EXTENSION_VERSION);
      claimInFlight = claim;
      void claim.finally(() => {
        if (claimInFlight === claim) claimInFlight = undefined;
      });
    }

    ensureApi("sys_WebSocket", "register", api());
    resetConnectionTimers();
    connectionState.phase = "connecting";
    connectionState.lastAttemptAt = new Date().toISOString();

    const wsUri = getBridgeUri(bridgeConfig);
    const attemptIndex = connectionState.attemptIndex;
    const openTimeoutMs = bridgeConfig.openTimeoutMs;

    connectionState.openTimeoutTimer = setTimeout(() => {
      const error = apiError("bridge_open_timeout", `Timed out waiting for EasyEDA MCP Bridge to open ${wsUri}.`);
      handleConnectionFailure(normalizeError(error), {
        manual: startOptions.manual,
        shouldRetry: true
      });
    }, openTimeoutMs);

    try {
      // EasyEDA ignores the callbacks of register() while a socket with this id is active, and an older
      // instance of this extension may own that socket. Close it so this instance's callbacks are bound.
      try {
        api().sys_WebSocket.close?.(WS_ID, 1000, `Replaced by EasyEDA MCP Bridge instance ${instanceId}`);
      } catch (closeError) {
        log("warn", "Could not close the previous MCP bridge socket", closeError);
      }
      api().sys_WebSocket.register(
        WS_ID,
        wsUri,
        async (event: MessageEvent<string>) => {
          await onMessage(event.data);
        },
        async () => {
          onConnectionChanged?.();
          connectionState.phase = "connected";
          connectionState.lastOpenAt = new Date().toISOString();
          connectionState.lastHandshakeAt = connectionState.lastOpenAt;
          connectionState.lastError = undefined;
          connectionState.compatibility = evaluateProtocolCompatibility(PROTOCOL_VERSION);
          connectionState.attemptIndex = 0;
          clearOpenTimeout();
          send({
            kind: "hello",
            client: "easyeda-pro-extension",
            version: EXTENSION_VERSION,
            protocolVersion: PROTOCOL_VERSION,
            instanceId,
            compatibility: connectionState.compatibility,
            capabilities: getCapabilities(),
            status: await getStatus()
          });
          startHeartbeat();
          if (!connectionState.connectedOnce || startOptions.manual) {
            connectionState.connectedOnce = true;
            showMessage("EasyEDA MCP Bridge", `Connected to ${wsUri}.`);
          }
        }
      );
    } catch (error) {
      handleConnectionFailure(normalizeError(error), {
        manual: startOptions.manual,
        shouldRetry: true
      });
      return;
    }

    log("warn", `Bridge connection attempt ${attemptIndex + 1} started for ${startOptions.reason} -> ${wsUri}`);
  }

  async function ensureConnected(connectOptions: {
    reason: string;
    manual: boolean;
    resetAttempts?: boolean;
  }): Promise<void> {
    if (connectOptions.resetAttempts) {
      connectionState.attemptIndex = 0;
    }

    if (connectionState.phase === "connecting") {
      return;
    }

    if (connectionState.phase === "connected" && !connectOptions.manual) {
      return;
    }

    await startBridge(connectOptions);
  }

  return {
    ensureConnected,
    connect(): void {
      void ensureConnected({ reason: "manual-connect", manual: true, resetAttempts: true });
    },
    reconnect(): void {
      onConnectionChanged?.();
      resetConnectionTimers();
      connectionState.phase = "idle";
      connectionState.attemptIndex = 0;
      void ensureConnected({ reason: "manual-reconnect", manual: true, resetAttempts: true });
    },
    send,
    getStatus,
    emitStatusUpdate,
    collectDiagnostics: () => collectDiagnosticsHelper(api, bridgeConfig, connectionState),
    getState: () => connectionState,
    getInstanceId: () => instanceId,
    acceptsCall(targetInstanceId?: string): boolean {
      // The server names the instance whose hello it saw last; trust it over local storage.
      if (targetInstanceId) return targetInstanceId === instanceId;
      return !retireIfSuperseded();
    }
  };
}
