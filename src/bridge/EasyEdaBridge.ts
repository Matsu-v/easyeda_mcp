import { randomUUID } from "node:crypto";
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
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer: NodeJS.Timeout;
  /** Answers from extension instances other than the current one; they are ignored. */
  staleAnswers: Array<{ instanceId?: string; extensionVersion?: string }>;
};

export type EasyEdaBridgeOptions = {
  host?: string;
  port?: number;
  /** Delay between bind retries when the port is already in use. */
  retryMs?: number;
  logger?: Pick<Console, "error" | "warn" | "info">;
};

export class EasyEdaBridge implements EditorClient {
  private readonly host: string;
  private readonly port: number;
  private readonly logger: Pick<Console, "error" | "warn" | "info">;
  private wss?: WebSocketServer;
  private socket?: WebSocket;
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
    const address = this.wss?.address();
    const activePort = typeof address === "object" && address ? address.port : this.port;
    return `ws://${this.host}:${activePort}`;
  }

  getStatus(): EditorStatus {
    return this.status;
  }

  /**
   * Starts the WebSocket bridge. If the port is already held (typically by
   * another MCP client, such as a second Claude Desktop or Claude Code session
   * running this server), the MCP server keeps running and retries in the
   * background instead of exiting, so the client still gets the tools and an
   * actionable error until the port frees up.
   */
  async start(): Promise<void> {
    if (this.wss || this.stopped === false) {
      return;
    }
    this.stopped = false;
    await this.tryListen();
  }

  private async tryListen(): Promise<void> {
    const wss = new WebSocketServer({ host: this.host, port: this.port });
    try {
      await new Promise<void>((resolve, reject) => {
        wss.once("listening", resolve);
        wss.once("error", reject);
      });
    } catch (error) {
      wss.close();
      if ((error as NodeJS.ErrnoException)?.code !== "EADDRINUSE") {
        this.stopped = true;
        throw error;
      }
      const message = `Port ${this.port} is already in use, most likely by another MCP client (for example a second Claude Desktop or Claude Code session) running this server. Close that session and this server will take over the port automatically. Retrying every ${this.retryMs / 1000}s.`;
      this.status = { ...createDisconnectedStatus(message), connectionState: "port-in-use" };
      this.logger.error(`[easyeda-mcp] ${message}`);
      if (!this.stopped) {
        this.retryTimer = setTimeout(() => {
          this.tryListen().catch((retryError) => this.logger.error(`[easyeda-mcp] ${String(retryError)}`));
        }, this.retryMs);
        this.retryTimer.unref?.();
      }
      return;
    }

    if (this.stopped) {
      wss.close();
      return;
    }
    this.wss = wss;
    this.wss.on("connection", (socket) => this.attachSocket(socket));
    this.wss.on("error", (error) => this.logger.error(`[easyeda-mcp] WebSocket bridge error: ${String(error)}`));
    this.status = createDisconnectedStatus();
    this.logger.error(`[easyeda-mcp] WebSocket bridge listening at ${this.endpoint}`);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.rejectAll(new BridgeUnavailableError("EasyEDA Pro bridge is stopping."));
    this.socket?.close();
    await new Promise<void>((resolve, reject) => {
      if (!this.wss) {
        resolve();
        return;
      }
      this.wss.close((error) => (error ? reject(error) : resolve()));
    });
    this.wss = undefined;
    this.socket = undefined;
    this.status = createDisconnectedStatus();
  }

  async call(method: string, params?: unknown, timeoutMs = 10_000): Promise<unknown> {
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
      }, timeoutMs);

      this.pending.set(requestId, {
        method,
        resolve,
        reject,
        timer,
        staleAnswers: []
      });
    });

    this.socket.send(JSON.stringify(message));
    return response;
  }

  private attachSocket(socket: WebSocket): void {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.rejectAll(new BridgeUnavailableError("EasyEDA Pro extension reconnected. Retry the MCP tool call."));
      this.socket.close(1012, "A newer EasyEDA Pro extension connection replaced this one.");
    }

    this.socket = socket;
    this.currentInstanceId = undefined;
    this.status = {
      connected: true,
      connectionState: "connecting",
      message: "EasyEDA Pro extension connected. Waiting for hello/status.",
      updatedAt: new Date().toISOString()
    };
    this.logger.error("[easyeda-mcp] EasyEDA Pro extension connected");

    socket.on("message", (data) => {
      if (this.socket !== socket) {
        // A replaced socket that has not finished closing.
        return;
      }
      try {
        this.handleMessage(parseClientMessage(data.toString()));
      } catch (error) {
        this.logger.warn(`[easyeda-mcp] Ignored invalid bridge message: ${String(error)}`);
      }
    });

    socket.on("close", () => {
      if (this.socket === socket) {
        this.socket = undefined;
        this.status = createDisconnectedStatus(
          "EasyEDA Pro extension disconnected. Keep the extension open or reopen EasyEDA Pro."
        );
        this.rejectAll(new BridgeUnavailableError(this.status.message));
      }
      this.logger.error("[easyeda-mcp] EasyEDA Pro extension disconnected");
    });
  }

  private handleMessage(message: ClientToServerMessage): void {
    if (message.kind === "hello") {
      const compatibility = evaluateProtocolCompatibility(message.protocolVersion);
      if (this.currentInstanceId && message.instanceId !== this.currentInstanceId) {
        this.logger.error(
          `[easyeda-mcp] Extension instance ${message.instanceId ?? "(no id)"} (${message.version}) replaced instance ${this.currentInstanceId} on the same socket.`
        );
      }
      this.currentInstanceId = message.instanceId;
      this.status = {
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
      };
      return;
    }

    if (message.kind === "status") {
      if (this.isStaleInstance(message.status.instanceId)) {
        this.warnStaleInstance(message.status.instanceId, message.status.extensionVersion, "status update");
        return;
      }
      const reportedProtocolVersion = message.status.protocolVersion ?? this.status.protocolVersion;
      const compatibility = evaluateProtocolCompatibility(reportedProtocolVersion);
      this.status = {
        ...this.status,
        ...message.status,
        connected: true,
        connectionState: compatibility.compatible ? "connected" : "blocked",
        compatibility,
        message: compatibility.compatible ? (message.status.message ?? this.status.message) : compatibility.reason,
        updatedAt: new Date().toISOString()
      };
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
      pending.reject(new BridgeRpcError(message.error.message, message.error.code, message.error.details));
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
