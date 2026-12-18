import { sql } from "drizzle-orm";
import {
  check,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { jsonb } from "./json";
import { tenantId } from "./tenant";

const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();

/**
 * A tenant's own machine, running a coworker's hands.
 *
 * The device is a tenant fact rather than a deployment one because that is the product: work runs
 * where the person lives, not on the server that schedules it, and nothing about a tenant's desktop
 * belongs to anybody else's.
 */
export const registeredDevices = pgTable(
  "registered_devices",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: tenantId(),
    /**
     * The machine's own stable identifier, minted by the runner and kept on disk.
     *
     * Unique per tenant rather than globally: two people may run a runner on the same prebuilt image
     * and share an identifier, and neither is thereby looking at the other's machine.
     */
    deviceId: text("device_id").notNull(),
    name: text("name").notNull(),
    /** Whatever the runner says it is (`win32`, `darwin`): shown, never decided on. */
    platform: text("platform"),
    /**
     * Hash of the bearer token the runner connects with, never the token.
     *
     * A database dump would otherwise be a set of working credentials for every machine in the
     * deployment, and a device token is not a small one: it lets its holder receive the work a
     * coworker is told to do on that person's desktop.
     */
    tokenHash: text("token_hash").notNull(),
    /**
     * The last moment this device said it was alive.
     *
     * Presence is READ from this rather than stored beside it: a status column is a second answer to
     * one question, and the two disagree the first time a machine is switched off at the wall. A
     * device that has not been heard from in `OFFLINE_AFTER_MS` is offline, and no close event,
     * restart or lost packet is needed for that to become true.
     */
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    /**
     * The read-only folders this machine offers, as its last heartbeat reported them (story F1, stage
     * 2, migration 0132): an opaque reference the runner made and the name its owner chose. Never a
     * path; that stays on the machine. An older runner reports nothing and this stays empty.
     */
    // This module's `jsonb`, which stores the array as an array (see json.ts), not as a string.
    roots: jsonb("roots").$type<DeviceRoot[]>().notNull().default([]),
    /**
     * The local apps (MCP) this machine offers, as its last heartbeat reported them (migration 0143):
     * an opaque reference the runner made and the name its owner chose. Never a command or a path.
     * An older runner reports nothing and this stays empty.
     */
    apps: jsonb("apps").$type<DeviceApp[]>().notNull().default([]),
    /**
     * The local apps whose own "read-only" claims the owner trusts (migration 0012), by reference.
     *
     * A tool an app marks read-only and not destructive runs without asking only when its app is in
     * this list. The hint is the app's own word about itself, and a wrong one would let a write run
     * unasked, so a new app starts out untrusted and every call asks until the owner turns this on.
     * Set by the owner on the web, never by the runner: a heartbeat rewrites `apps`, not this. A
     * reference that is no longer reported stays here, so an app switched off and back on keeps it;
     * one removed and added again gets a new reference and starts untrusted.
     */
    trustedAppRefs: jsonb("trusted_app_refs")
      .$type<string[]>()
      .notNull()
      .default([]),
    /**
     * The person who paired this machine (migration 0215): the owner an external ACP agent running
     * on it answers to. Null for a device paired before 0215 in a tenant with more than one user.
     */
    pairedByUserId: text("paired_by_user_id"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex("registered_devices_tenant_device_idx").on(
      table.tenantId,
      table.deviceId,
    ),
    index("registered_devices_tenant_idx").on(table.tenantId),
    check(
      "registered_devices_roots_shape",
      sql`jsonb_typeof(${table.roots}) = 'array' AND jsonb_array_length(${table.roots}) <= 50`,
    ),
    check(
      "registered_devices_apps_shape",
      sql`jsonb_typeof(${table.apps}) = 'array' AND jsonb_array_length(${table.apps}) <= 50`,
    ),
    check(
      "registered_devices_trusted_app_refs_shape",
      sql`jsonb_typeof(${table.trustedAppRefs}) = 'array' AND jsonb_array_length(${table.trustedAppRefs}) <= 50`,
    ),
  ],
);

/** One read-only folder a machine offers: its opaque reference and its owner's name for it. */
export type DeviceRoot = { ref: string; name: string };

/** One local app a machine offers: its opaque reference and its owner's name for it. */
export type DeviceApp = { ref: string; name: string };

/** How long a device may be silent before the screen calls it offline. */
export const OFFLINE_AFTER_MS = 60_000;

/**
 * A one-time code that turns a machine into a device.
 *
 * The pairing is the only thing standing between a stranger and "run my coworker's tool calls on my
 * desktop", so the code is short, single-use and short-lived, and it is minted by a signed-in person
 * looking at their own screen. The runner never carries a password, and no route accepts one.
 */
export const devicePairCodes = pgTable(
  "device_pair_codes",
  {
    code: text("code").primaryKey(),
    tenantId: tenantId(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    /** When it was spent. A spent code is refused rather than reusable — this is a credential. */
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: createdAt(),
    /** The device this code admitted, kept so a spent code still explains the machine it made. */
    deviceId: text("device_id"),
    /** The signed-in person who minted this code; becomes the device's `pairedByUserId`. */
    mintedByUserId: text("minted_by_user_id"),
  },
  (table) => [
    index("device_pair_codes_tenant_idx").on(table.tenantId),
    index("device_pair_codes_expires_idx").on(table.expiresAt),
  ],
);
