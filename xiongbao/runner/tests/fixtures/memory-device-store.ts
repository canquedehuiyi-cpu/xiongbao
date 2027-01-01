/**
 * The parts of the server's device store that the register route and the runner socket handlers
 * call, kept in memory.
 *
 * Shared by `runner-package.test.ts` and `scripts/ci/sidecar-browser-probe.ts`: both start a compiled
 * runner against the server's own runner routes, and only the store is replaced, because Postgres is
 * not what either of them proves.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  type DeviceOwner,
  type DeviceRecord,
  type DeviceStore,
  normalizePairCode,
} from "../../../server/src/devices/store";

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 8;
const CODE_TTL_MS = 600_000;
const CANCELLED_CODE_EXPIRES_AT = new Date(0);

export type MemoryPairCode = {
  tenantId: string;
  mintedByUserId: string | null;
  expiresAt: Date;
  usedAt: Date | null;
  deviceId: string | null;
};

function mintCode(existing: ReadonlyMap<string, MemoryPairCode>): string {
  for (let attempt = 0; attempt < 16; attempt++) {
    const bytes = randomBytes(CODE_LENGTH);
    const code = Array.from(
      bytes,
      (byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length],
    ).join("");
    if (!existing.has(code)) return code;
  }
  throw new Error("Could not allocate a unique pairing code.");
}

export function memoryDeviceStore(options?: { now?: () => number }) {
  const now = options?.now ?? Date.now;
  const pairCodes = new Map<string, MemoryPairCode>();
  const devices = new Map<
    string,
    DeviceRecord & { tenantId: string; tokenHash: string }
  >();
  const hash = (token: string) =>
    createHash("sha256").update(token).digest("hex");
  const byToken = (token: string) =>
    [...devices.values()].find((device) => device.tokenHash === hash(token));
  const ownerOf = (
    device: DeviceRecord & { tenantId: string; tokenHash: string },
  ): DeviceOwner => ({
    id: device.id,
    tenantId: device.tenantId,
    deviceId: device.deviceId,
    account: `${device.tenantId}/${device.pairedByUserId}`,
    credentialVersion: device.tokenHash,
  });

  const store: DeviceStore = {
    async mintPairCode(tenantId, mintedByUserId) {
      const code = mintCode(pairCodes);
      const expiresAt = new Date(now() + CODE_TTL_MS);
      pairCodes.set(code, {
        tenantId,
        mintedByUserId,
        expiresAt,
        usedAt: null,
        deviceId: null,
      });
      return { code, expiresAt };
    },
    async cancelPairCode(tenantId, mintedByUserId, code) {
      const wanted = normalizePairCode(code);
      if (!wanted) return;
      const entry = pairCodes.get(wanted);
      if (
        !entry ||
        entry.tenantId !== tenantId ||
        entry.mintedByUserId === null ||
        entry.mintedByUserId !== mintedByUserId ||
        entry.usedAt !== null ||
        entry.expiresAt.getTime() <= now()
      )
        return;
      entry.expiresAt = new Date(CANCELLED_CODE_EXPIRES_AT.getTime());
    },
    async pairCodeStatus(tenantId, mintedByUserId, code) {
      const wanted = normalizePairCode(code);
      if (!wanted) return { state: "unavailable" };
      const entry = pairCodes.get(wanted);
      if (
        !entry ||
        entry.tenantId !== tenantId ||
        entry.mintedByUserId === null ||
        entry.mintedByUserId !== mintedByUserId
      )
        return { state: "unavailable" };
      if (entry.usedAt !== null) {
        return entry.deviceId
          ? { state: "used", deviceId: entry.deviceId }
          : { state: "unavailable" };
      }
      return entry.expiresAt.getTime() > now()
        ? { state: "waiting" }
        : { state: "unavailable" };
    },
    async pendingPairCodes(tenantId, mintedByUserId) {
      const at = now();
      let count = 0;
      let latestMs = -Infinity;
      for (const entry of pairCodes.values()) {
        if (
          entry.tenantId !== tenantId ||
          entry.mintedByUserId === null ||
          entry.mintedByUserId !== mintedByUserId ||
          entry.usedAt !== null ||
          entry.expiresAt.getTime() <= at
        )
          continue;
        count += 1;
        const ms = entry.expiresAt.getTime();
        if (ms > latestMs) latestMs = ms;
      }
      return {
        count,
        latestExpiresAt: count > 0 ? new Date(latestMs) : null,
      };
    },
    async cancelPendingPairCodes(tenantId, mintedByUserId) {
      const at = now();
      let cancelled = 0;
      for (const entry of pairCodes.values()) {
        if (
          entry.tenantId !== tenantId ||
          entry.mintedByUserId === null ||
          entry.mintedByUserId !== mintedByUserId ||
          entry.usedAt !== null ||
          entry.expiresAt.getTime() <= at
        )
          continue;
        entry.expiresAt = new Date(CANCELLED_CODE_EXPIRES_AT.getTime());
        cancelled += 1;
      }
      return { cancelled };
    },
    async redeemPairCode(input) {
      const wanted = input.code.trim().toUpperCase();
      const entry = pairCodes.get(wanted);
      const at = now();
      if (!entry || entry.usedAt !== null || entry.expiresAt.getTime() <= at)
        return null;
      entry.usedAt = new Date(at);
      entry.deviceId = input.deviceId;
      const token = `obot_dev_${randomBytes(24).toString("hex")}`;
      const device = {
        id: crypto.randomUUID(),
        tenantId: entry.tenantId,
        deviceId: input.deviceId,
        name: input.name,
        platform: input.platform,
        lastSeenAt: null,
        pairedAt: new Date(at),
        online: false,
        // The first computer is the one employees use; a further one does not take its place.
        inUse:
          devices.get(`${entry.tenantId}/${input.deviceId}`)?.inUse ??
          ![...devices.values()].some(
            (other) => other.tenantId === entry.tenantId,
          ),
        pairedByUserId: entry.mintedByUserId,
        // The read-only folders the machine offers (F1 stage 2); a fresh pairing offers none.
        roots: [],
        // The local apps (MCP) it offers; a fresh pairing offers none.
        apps: [],
        tokenHash: hash(token),
      };
      devices.set(`${entry.tenantId}/${input.deviceId}`, device);
      return {
        token,
        device,
        account: `${entry.tenantId}/${device.pairedByUserId}`,
      };
    },
    async list(tenantId) {
      return [...devices.values()].filter((d) => d.tenantId === tenantId);
    },
    async choose({ tenantId, deviceId }) {
      for (const device of devices.values())
        if (device.tenantId === tenantId)
          device.inUse = device.deviceId === deviceId;
    },
    async sayOnCard() {},
    async goesOn(tenantId, { deviceId, choose }) {
      if (choose) await this.choose({ tenantId, deviceId });
      return "yes";
    },
    async inConversation() {
      return { uses: null, waiting: {} };
    },
    async usedInThread() {
      return undefined;
    },
    async tenantForCode(code) {
      const wanted = code.trim().toUpperCase();
      if (!wanted) return null;
      const entry = pairCodes.get(wanted);
      if (!entry || entry.usedAt !== null || entry.expiresAt.getTime() <= now())
        return null;
      return entry.tenantId;
    },
    async deviceForToken(token) {
      const device = byToken(token);
      return device ? ownerOf(device) : null;
    },
    async isCurrent(owner) {
      const device = devices.get(`${owner.tenantId}/${owner.deviceId}`);
      return device?.tokenHash === owner.credentialVersion;
    },
    async isRegistered(target, credentialVersion) {
      const device = devices.get(`${target.tenantId}/${target.deviceId}`);
      return Boolean(
        device &&
          (!credentialVersion || device.tokenHash === credentialVersion),
      );
    },
    async heartbeat(tenantId, deviceId) {
      const device = devices.get(`${tenantId}/${deviceId}`);
      if (device) device.lastSeenAt = new Date(now());
    },
    // Enabling an app writes it on the device record; this probe enables none.
    async rememberApp() {},
    // Trusting an app's read-only claims is the owner's call on the web page; this probe makes none.
    async setAppTrust() {
      return { ok: false, reason: "no_app" } as const;
    },
    async remove(tenantId, id) {
      for (const [key, device] of devices) {
        if (device.tenantId === tenantId && device.id === id) {
          devices.delete(key);
          return true;
        }
      }
      return false;
    },
  };
  return { store, devices, pairCodes };
}
