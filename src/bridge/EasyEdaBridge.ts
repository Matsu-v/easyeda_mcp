import { randomUUID } from "node:crypto";
import http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import type { EditorClient } from "../editor/EditorClient.js";
import {
  type BridgeCallMessage,
  type ClientToServerMessage,
  createDisconnectedStatus,
  evaluateProtocolCompatibility,
  type EditorStatus,
  parseClientMessage
} from "../protocol/messages.js";
import {
  BridgeProtocolCompatibilityError,
  BridgeRpcError,
  BridgeTimeoutError,
  BridgeUnavailableError
} from "./errors.js";

type PendingCall = {
  method: string;
  timeoutMs: number;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: NodeJS.Timeout;
  /** Answers from extension instances other than the current one; they are ignored. */
  staleAnswers: Array<{ instanceId?: string; extensionVersion?: string }>;
  /** Called with the extension instance that answered, before the call settles. */
  onAnswer?: (source: AnswerSource) => void;
};

/** The extension instance behind an answer; relayed to peers so their `lastResponder` stays accurate. */
type AnswerSource = { instanceId?: string; extensionVersion?: string };

export type EasyEdaBridgeOptions = {
  host?: string;
  port?: number;
  /** Delay between bind retries when the port is held by something that cannot be relayed through. */
  retryMs?: number;
  logger?: Pick<Console, "error" | "warn" | "info">;
};

/** HTTP path a bridge owner answers so other server instances can recognize it before relaying. */
export const BRIDGE_INFO_PATH = "/easyeda-mcp/info";
/** WebSocket path other server instances use to relay calls through the bridge owner. */
export const BRIDGE_PEER_PATH = "/easyeda-mcp/peer";
const BRIDGE_RELAY_VERSION = 1;
/** Extra time a relaying instance waits beyond the owner's own call timeout. */
const RELAY_TIMEOUT_MARGIN_MS = 2_000;

type SerializedBridgeError = {
  message: string;
  code?: string;
  details?: unknown;
  type?: "unavailable" | "timeout" | "compatibility" | "rpc";
  expectedProtocolVersion?: string;
  actualProtocolVersion?: string;
};

/**
 * Local WebSocket bridge between the MCP server and the EasyEDA Pro extension.
 *
 * Only one process can own the bridge port, but MCP clients often run several
 * instances of this server at once (Claude Desktop starts servers twice; Claude
 * Desktop and Claude Code may run side by side). So the bridge has two modes:
 *
 * - **owner**: listens on the port, talks to the extension, and also accepts
 *   relay connections from other instances on {@link BRIDGE_PEER_PATH}.
 * - **relay**: the port is held by another instance of this server, so calls
 *   are forwarded through it and its status is mirrored. If the owner exits,
 *   the relay tries to take the port over.
 *
 * If the port is held by something that is not a relay-capable instance (an
 * unrelated program, or an older version of this server), the bridge reports
 * `port-in-use` and retries periodically instead of exiting.
 */
export class EasyEdaBridge implements EditorClient {
  private readonly host: string;
  private readonly port: number;
  private readonly logger: Pick<Console, "error" | "warn" | "info">;
  private httpServer?: http.Server;
  private wss?: WebSocketServer;
  private socket?: WebSocket;
  private relay?: WebSocket;
  private readonly peers = new Set<WebSocket>();
  private readonly pending = new Map<string, PendingCall>();
  private status: EditorStatus = createDisconnectedStatus();
  /**
   * Instance id from the latest hello. Re-importing the extension in EasyEDA Pro can leave an older instance
   * running on the same socket (EasyEDA shares one `sys_WebSocket` per extension and id); only the instance that
   * said hello last may answer calls or update the status.
   */
  private currentInstanceId?: string;
  private readonly warnedStaleInstances = new Set<string>();
  private readonly retryMs: number;
  private retryTimer?: NodeJS.Timeout;
  private stopped?: boolean;

  constructor(options: EasyEdaBridgeOptions = {}) {
    const envHost = process.env.EASYEDA_MCP_WS_HOST?.trim();
    const envPort = process.env.EASYEDA_MCP_WS_PORT?.trim();
    this.host = options.host ?? (envHost || "127.0.0.1");
    this.port = options.port ?? (envPort ? Number(envPort) : 8765);
    this.retryMs = options.retryMs ?? 5_000;
    this.logger = options.logger ?? console;
  }

  get endpoint(): string {
    const address = this.httpServer?.address();
    const activePort = typeof address === "object" && address ? address.port : this.port;
    return `ws://${this.host}:${activePort}`;
  }

  /** "owner" when this instance holds the port, "relay" when it forwards through another instance. */
  get mode(): "owner" | "relay" | "waiting" {
    if (this.wss) {
      return "owner";
    }
    return this.relay?.readyState === WebSocket.OPEN ? "relay" : "waiting";
  }

  getStatus(): EditorStatus {
    return this.status;
  }

  async start(): Promise<void> {
    if (this.wss || this.stopped === false) {
      return;
    }
    this.stopped = false;
    await this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.rejectAll(new BridgeUnavailableError("EasyEDA Pro bridge is stopping."));
    this.relay?.close();
    this.relay = undefined;
    this.socket?.close();
    for (const peer of this.peers) {
      peer.terminate();
    }
    this.peers.clear();
    await this.closeServer();
    this.socket = undefined;
    this.status = createDisconnectedStatus();
  }

  async call(method: string, params?: unknown, timeoutMs = 10_000): Promise<unknown> {
    return this.dispatch(method, params, timeoutMs);
  }

  private async dispatch(
    method: string,
    params: unknown,
    timeoutMs: number,
    onAnswer?: (source: AnswerSource) => void
  ): Promise<unknown> {
    if (this.relay?.readyState === WebSocket.OPEN) {
      return this.send(this.relay, method, params, timeoutMs, timeoutMs + RELAY_TIMEOUT_MARGIN_MS, onAnswer);
    }

    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      throw this.wss ? new BridgeUnavailableError() : new BridgeUnavailableError(this.status.message);
    }

    if (this.status.compatibility && !this.status.compatibility.compatible) {
      throw new BridgeProtocolCompatibilityError(
        this.status.compatibility.reason ?? "EasyEDA Pro extension protocol is incompatible with the MCP server.",
        this.status.compatibility.expectedProtocolVersion,
        this.status.compatibility.actualProtocolVersion
      );
    }

    return this.send(this.socket, method, params, timeoutMs, timeoutMs, onAnswer);
  }

  // ---------------------------------------------------------------------------
  // Startup: become the owner, else relay through the owner, else wait.
  // ---------------------------------------------------------------------------

  private async connect(): Promise<void> {
    if (this.stopped) {
      return;
    }
    if (await this.tryListen()) {
      return;
    }
    if (await this.tryRelay()) {
      return;
    }
    const message = `Port ${this.port} is already in use by another program, or by an older EasyEDA MCP server that cannot share it. Close the other MCP client session (for example another Claude Desktop or Claude Code window) and this server will take over the port automatically. Retrying every ${this.retryMs / 1000}s.`;
    this.setStatus({ ...createDisconnectedStatus(message), connectionState: "port-in-use" });
    this.logger.error(`[easyeda-mcp] ${message}`);
    this.scheduleReconnect(this.retryMs);
  }

  private scheduleReconnect(delayMs: number): void {
    if (this.stopped || this.retryTimer) {
      return;
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.connect().catch((error) => this.logger.error(`[easyeda-mcp] ${String(error)}`));
    }, delayMs);
    this.retryTimer.unref?.();
  }

  /** Returns true when this instance now owns the port; false on EADDRINUSE. */
  private async tryListen(): Promise<boolean> {
    const httpServer = http.createServer((req, res) => this.handleHttp(req, res));
    try {
      await new Promise<void>((resolve, reject) => {
        httpServer.once("listening", resolve);
        httpServer.once("error", reject);
        httpServer.listen(this.port, this.host);
      });
    } catch (error) {
      httpServer.close();
      if ((error as NodeJS.ErrnoException)?.code === "EADDRINUSE") {
        return false;
      }
      this.stopped = true;
      throw error;
    }

    if (this.stopped) {
      httpServer.close();
      return true;
    }

    const wss = new WebSocketServer({ server: httpServer });
    wss.on("connection", (socket, request) => {
      if (request.url === BRIDGE_PEER_PATH) {
        this.attachPeer(socket);
      } else {
        this.attachSocket(socket);
      }
    });
    wss.on("error", (error) => this.logger.error(`[easyeda-mcp] WebSocket bridge error: ${String(error)}`));
    httpServer.on("error", (error) => this.logger.error(`[easyeda-mcp] WebSocket bridge error: ${String(error)}`));
    this.httpServer = httpServer;
    this.wss = wss;
    this.setStatus(createDisconnectedStatus());
    this.logger.error(`[easyeda-mcp] WebSocket bridge listening at ${this.endpoint}`);
    return true;
  }

  private handleHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (req.method === "GET" && req.url === BRIDGE_INFO_PATH) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ server: "easyeda-pro-mcp", relay: BRIDGE_RELAY_VERSION, pid: process.pid }));
      return;
    }
    res.writeHead(426, { "content-type": "text/plain" });
    res.end("Upgrade Required");
  }

  private async closeServer(): Promise<void> {
    const wss = this.wss;
    const httpServer = this.httpServer;
    this.wss = undefined;
    this.httpServer = undefined;
    if (wss) {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
    if (httpServer) {
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  }

  // ---------------------------------------------------------------------------
  // Relay mode: forward calls through the instance that owns the port.
  // ---------------------------------------------------------------------------

  /**
   * Relays only through an owner that identifies itself on BRIDGE_INFO_PATH.
   * Older servers treat every WebSocket connection as the extension and would
   * drop the real extension, so they are never connected to.
   */
  private async tryRelay(): Promise<boolean> {
    if (!(await this.ownerSupportsRelay())) {
      return false;
    }

    const relay = new WebSocket(`ws://${this.host}:${this.port}${BRIDGE_PEER_PATH}`);
    // Listen before "open" resolves: the owner sends its status immediately, and
    // that frame can arrive in the same chunk as the handshake response.
    relay.on("message", (data) => {
      try {
        this.handleMessage(parseClientMessage(data.toString()), true);
      } catch (error) {
        this.logger.warn(`[easyeda-mcp] Ignored invalid relay message: ${String(error)}`);
      }
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Relay connection timed out.")), 2_000);
        relay.once("open", () => {
          clearTimeout(timer);
          resolve();
        });
        relay.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
      });
    } catch {
      relay.terminate();
      return false;
    }

    if (this.stopped) {
      relay.close();
      return true;
    }

    this.relay = relay;
    relay.on("error", () => undefined);
    relay.on("close", () => {
      if (this.relay !== relay) {
        return;
      }
      this.relay = undefined;
      this.rejectAll(
        new BridgeUnavailableError("The MCP server instance that owned the EasyEDA bridge exited. Retry the tool call.")
      );
      this.setStatus(createDisconnectedStatus("Bridge owner exited. Taking over the EasyEDA bridge port."));
      this.logger.error("[easyeda-mcp] Bridge owner exited; taking over the port");
      // Small random delay so several relaying instances do not race in lockstep.
      this.scheduleReconnect(100 + Math.floor(Math.random() * 400));
    });
    this.logger.error(
      `[easyeda-mcp] Port ${this.port} is owned by another EasyEDA MCP server instance; relaying calls through it`
    );
    return true;
  }

  private ownerSupportsRelay(): Promise<boolean> {
    return new Promise((resolve) => {
      const request = http.get(
        { host: this.host, port: this.port, path: BRIDGE_INFO_PATH, timeout: 1_500 },
        (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => {
            body += chunk;
          });
          response.on("end", () => {
            try {
              const info = JSON.parse(body) as { server?: unknown; relay?: unknown };
              resolve(
                response.statusCode === 200 &&
                  info.server === "easyeda-pro-mcp" &&
                  typeof info.relay === "number" &&
                  info.relay >= BRIDGE_RELAY_VERSION
              );
            } catch {
              resolve(false);
            }
          });
        }
      );
      request.on("timeout", () => request.destroy());
      request.on("error", () => resolve(false));
    });
  }

  /** Owner side of a relay connection from another server instance. */
  private attachPeer(peer: WebSocket): void {
    this.peers.add(peer);
    this.sendStatus(peer);
    peer.on("message", (data) => {
      let message: Partial<BridgeCallMessage>;
      try {
        message = JSON.parse(data.toString()) as Partial<BridgeCallMessage>;
      } catch {
        return;
      }
      if (message.kind !== "call" || typeof message.requestId !== "string" || typeof message.method !== "string") {
        return;
      }
      const { requestId, method } = message;
      // Pass on which extension instance answered, so the peer's live_status shows the real responder.
      let source: AnswerSource = {};
      this.dispatch(method, message.params, message.timeoutMs ?? 10_000, (answeredBy) => {
        source = answeredBy;
      }).then(
        (result) => this.sendTo(peer, { kind: "result", requestId, result, ...definedFields(source) }),
        (error: unknown) =>
          this.sendTo(peer, { kind: "error", requestId, error: serializeError(error), ...definedFields(source) })
      );
    });
    peer.on("error", () => undefined);
    peer.on("close", () => {
      this.peers.delete(peer);
    });
  }

  private setStatus(status: EditorStatus): void {
    this.status = status;
    for (const peer of this.peers) {
      this.sendStatus(peer);
    }
  }

  private sendStatus(peer: WebSocket): void {
    this.sendTo(peer, { kind: "status", status: this.status });
  }

  private sendTo(socket: WebSocket, message: unknown): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
    }
  }

  // ---------------------------------------------------------------------------
  // Extension connection (owner mode) and shared message handling.
  // ---------------------------------------------------------------------------

  private send(
    target: WebSocket,
    method: string,
    params: unknown,
    timeoutMs: number,
    waitMs: number,
    onAnswer?: (source: AnswerSource) => void
  ): Promise<unknown> {
    const requestId = randomUUID();
    const message: BridgeCallMessage = {
      kind: "call",
      requestId,
      method,
      params,
      timeoutMs,
      ...(this.currentInstanceId ? { targetInstanceId: this.currentInstanceId } : {})
    };

    const response = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(requestId);
        this.pending.delete(requestId);
        const stale = entry?.staleAnswers.at(-1);
        reject(
          stale
            ? new BridgeUnavailableError(
                `Only a stale EasyEDA Pro extension instance (version ${stale.extensionVersion ?? "unknown"}) answered "${method}"; its answer was ignored. Restart EasyEDA Pro so only the newest extension runs, then retry.`
              )
            : new BridgeTimeoutError(method, timeoutMs)
        );
      }, waitMs);

      this.pending.set(requestId, {
        method,
        timeoutMs,
        resolve,
        reject,
        timer,
        staleAnswers: [],
        onAnswer
      });
    });

    target.send(JSON.stringify(message));
    return response;
  }

  private attachSocket(socket: WebSocket): void {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.rejectAll(new BridgeUnavailableError("EasyEDA Pro extension reconnected. Retry the MCP tool call."));
      this.socket.close(1012, "A newer EasyEDA Pro extension connection replaced this one.");
    }

    this.socket = socket;
    this.currentInstanceId = undefined;
    this.setStatus({
      connected: true,
      connectionState: "connecting",
      message: "EasyEDA Pro extension connected. Waiting for hello/status.",
      updatedAt: new Date().toISOString()
    });
    this.logger.error("[easyeda-mcp] EasyEDA Pro extension connected");

    socket.on("message", (data) => {
      if (this.socket !== socket) {
        // A replaced socket that has not finished closing.
        return;
      }
      try {
        this.handleMessage(parseClientMessage(data.toString()), false);
      } catch (error) {
        this.logger.warn(`[easyeda-mcp] Ignored invalid bridge message: ${String(error)}`);
      }
    });

    socket.on("close", () => {
      if (this.socket === socket) {
        this.socket = undefined;
        this.setStatus(
          createDisconnectedStatus("EasyEDA Pro extension disconnected. Keep the extension open or reopen EasyEDA Pro.")
        );
        this.rejectAll(new BridgeUnavailableError(this.status.message));
      }
      this.logger.error("[easyeda-mcp] EasyEDA Pro extension disconnected");
    });
  }

  private handleMessage(message: ClientToServerMessage, fromRelay: boolean): void {
    if (fromRelay && message.kind === "status") {
      // The owner already evaluated compatibility and stale instances; mirror its view as-is.
      this.status = {
        ...(message.status as EditorStatus),
        lastResponder: message.status.lastResponder ?? this.status.lastResponder
      };
      return;
    }

    if (message.kind === "hello") {
      const compatibility = evaluateProtocolCompatibility(message.protocolVersion);
      if (this.currentInstanceId && message.instanceId !== this.currentInstanceId) {
        this.logger.error(
          `[easyeda-mcp] Extension instance ${message.instanceId ?? "(no id)"} (${message.version}) replaced instance ${this.currentInstanceId} on the same socket.`
        );
      }
      this.currentInstanceId = message.instanceId;
      this.setStatus({
        connected: true,
        connectionState: compatibility.compatible ? "connected" : "blocked",
        extensionVersion: message.version,
        instanceId: message.instanceId,
        protocolVersion: message.protocolVersion,
        compatibility,
        capabilities: message.capabilities,
        ...message.status,
        message: compatibility.compatible ? message.status?.message : compatibility.reason,
        updatedAt: new Date().toISOString()
      });
      return;
    }

    if (message.kind === "status") {
      if (this.isStaleInstance(message.status.instanceId)) {
        this.warnStaleInstance(message.status.instanceId, message.status.extensionVersion, "status update");
        return;
      }
      const reportedProtocolVersion = message.status.protocolVersion ?? this.status.protocolVersion;
      const compatibility = evaluateProtocolCompatibility(reportedProtocolVersion);
      this.setStatus({
        ...this.status,
        ...message.status,
        connected: true,
        connectionState: compatibility.compatible ? "connected" : "blocked",
        compatibility,
        message: compatibility.compatible ? (message.status.message ?? this.status.message) : compatibility.reason,
        updatedAt: new Date().toISOString()
      });
      return;
    }

    if (message.kind === "result") {
      const pending = this.pending.get(message.requestId);
      if (!pending || this.ignoreStaleAnswer(pending, message)) {
        return;
      }
      this.recordResponder(pending, message);
      clearTimeout(pending.timer);
      this.pending.delete(message.requestId);
      pending.resolve(message.result);
      return;
    }

    if (message.kind === "error") {
      const pending = this.pending.get(message.requestId);
      if (!pending || this.ignoreStaleAnswer(pending, message)) {
        return;
      }
      this.recordResponder(pending, message);
      clearTimeout(pending.timer);
      this.pending.delete(message.requestId);
      pending.reject(
        fromRelay
          ? deserializeError(message.error as SerializedBridgeError, pending)
          : new BridgeRpcError(message.error.message, message.error.code, message.error.details)
      );
    }
  }

  /** True when the current instance is known and `instanceId` is a different (or missing) one. */
  private isStaleInstance(instanceId: string | undefined): boolean {
    return this.currentInstanceId !== undefined && instanceId !== this.currentInstanceId;
  }

  private warnStaleInstance(instanceId: string | undefined, version: string | undefined, what: string): void {
    const key = instanceId ?? `(no id) ${version ?? ""}`;
    if (this.warnedStaleInstances.has(key)) return;
    this.warnedStaleInstances.add(key);
    this.logger.error(
      `[easyeda-mcp] Ignored ${what} from stale extension instance ${instanceId ?? "(no id)"} (version ${version ?? "unknown"}); current instance is ${this.currentInstanceId}. Restart EasyEDA Pro to stop the old instance.`
    );
  }

  private ignoreStaleAnswer(
    pending: PendingCall,
    message: { instanceId?: string; extensionVersion?: string }
  ): boolean {
    if (!this.isStaleInstance(message.instanceId)) return false;
    pending.staleAnswers.push({ instanceId: message.instanceId, extensionVersion: message.extensionVersion });
    this.warnStaleInstance(message.instanceId, message.extensionVersion, `the answer to "${pending.method}"`);
    return true;
  }

  private recordResponder(pending: PendingCall, message: { instanceId?: string; extensionVersion?: string }): void {
    pending.onAnswer?.({ instanceId: message.instanceId, extensionVersion: message.extensionVersion });
    this.status = {
      ...this.status,
      lastResponder: {
        method: pending.method,
        instanceId: message.instanceId,
        extensionVersion: message.extensionVersion,
        at: new Date().toISOString()
      }
    };
  }

  private rejectAll(error: Error): void {
    for (const [requestId, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(requestId);
    }
  }
}

function definedFields(source: AnswerSource): AnswerSource {
  return {
    ...(source.instanceId !== undefined ? { instanceId: source.instanceId } : {}),
    ...(source.extensionVersion !== undefined ? { extensionVersion: source.extensionVersion } : {})
  };
}

function serializeError(error: unknown): SerializedBridgeError {
  if (error instanceof BridgeUnavailableError) {
    return { type: "unavailable", message: error.message };
  }
  if (error instanceof BridgeTimeoutError) {
    return { type: "timeout", message: error.message };
  }
  if (error instanceof BridgeProtocolCompatibilityError) {
    return {
      type: "compatibility",
      message: error.message,
      expectedProtocolVersion: error.expectedProtocolVersion,
      actualProtocolVersion: error.actualProtocolVersion
    };
  }
  if (error instanceof BridgeRpcError) {
    return { type: "rpc", message: error.message, code: error.code, details: error.details };
  }
  return { type: "rpc", message: error instanceof Error ? error.message : String(error) };
}

function deserializeError(error: SerializedBridgeError, pending: PendingCall): Error {
  switch (error.type) {
    case "unavailable":
      return new BridgeUnavailableError(error.message);
    case "timeout":
      return new BridgeTimeoutError(pending.method, pending.timeoutMs);
    case "compatibility":
      return new BridgeProtocolCompatibilityError(
        error.message,
        error.expectedProtocolVersion ?? "",
        error.actualProtocolVersion
      );
    default:
      return new BridgeRpcError(error.message, error.code, error.details);
  }
}
