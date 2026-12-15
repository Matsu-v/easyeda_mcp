import { log } from "./helpers.js";
import type { EasyEdaApi } from "./types.js";

/**
 * Re-importing the extension in EasyEDA Pro can leave the previous extension instance running. All instances
 * share one `sys_WebSocket` connection, because EasyEDA keys it by extension UUID and socket id, and
 * `register()` with an id that is still active ignores the new callbacks. Without care an old instance keeps
 * answering bridge calls.
 *
 * Each load gets its own instance id. The instance that activates or reconnects last records itself in the
 * extension's user config (shared by all instances of this extension), and other instances retire.
 */
export const ACTIVE_INSTANCE_KEY = "mcpBridge.activeInstance";

export interface InstanceClaim {
  instanceId: string;
  version: string;
  claimedAt: string;
}

export function createInstanceId(): string {
  const random =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10);
  return `${Date.now().toString(36)}-${random}`;
}

/** The instance recorded as active, or `undefined` when nothing is recorded or the storage API is unavailable. */
export function readActiveInstance(api: EasyEdaApi): InstanceClaim | undefined {
  try {
    const value = api.sys_Storage?.getExtensionUserConfig?.(ACTIVE_INSTANCE_KEY);
    if (value && typeof value === "object" && typeof (value as InstanceClaim).instanceId === "string") {
      return value as InstanceClaim;
    }
  } catch (error) {
    log("warn", "Could not read the active MCP bridge instance", error);
  }
  return undefined;
}

/** Records this instance as the active one. Returns `false` when EasyEDA did not store it. */
export async function claimActiveInstance(api: EasyEdaApi, instanceId: string, version: string): Promise<boolean> {
  try {
    const claim: InstanceClaim = { instanceId, version, claimedAt: new Date().toISOString() };
    const stored = await api.sys_Storage?.setExtensionUserConfig?.(ACTIVE_INSTANCE_KEY, claim);
    return stored === true;
  } catch (error) {
    log("warn", "Could not record the active MCP bridge instance", error);
    return false;
  }
}

/** The newer instance that replaced `instanceId`, or `undefined` while this instance is still the active one. */
export function supersedingInstance(api: EasyEdaApi, instanceId: string): InstanceClaim | undefined {
  const active = readActiveInstance(api);
  return active && active.instanceId !== instanceId ? active : undefined;
}
