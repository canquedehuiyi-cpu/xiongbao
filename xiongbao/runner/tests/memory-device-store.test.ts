import { expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import type { AppVariables } from "../../server/src/auth/guards";
import {
  createDeviceRoutes,
  createRunnerRoutes,
} from "../../server/src/devices/routes";
import { normalizePairCode } from "../../server/src/devices/store";
import { memoryDeviceStore } from "./fixtures/memory-device-store";

const actor =
  (id: string): MiddlewareHandler<{ Variables: AppVariables }> =>
  async (context, next) => {
    context.set("actor", {
      id,
      email: `${id}@example.test`,
      role: "user" as const,
    });
    await next();
  };

test("memoryDeviceStore mints codes accepted by normalizePairCode and tracks two windows separately", async () => {
  const clock = { value: Date.UTC(2026, 11, 28, 10, 0, 0) };
  const memory = memoryDeviceStore({ now: () => clock.value });
  const tenant = "mem-tenant-a";
  const mine = createDeviceRoutes(memory.store, actor(tenant));
  const runner = createRunnerRoutes(memory.store);

  // Verify alphabet compatibility across many minted codes (no 0/1/I/L/O).
  for (let i = 0; i < 40; i++) {
    const minted = await memory.store.mintPairCode(tenant, tenant);
    expect(normalizePairCode(minted.code)).toBe(minted.code);
    expect(minted.code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/);
  }

  const codeA = (await memory.store.mintPairCode(tenant, tenant)).code;
  const codeB = (await memory.store.mintPairCode(tenant, tenant)).code;

  expect(
    await memory.store.pairCodeStatus(
      tenant,
      tenant,
      ` ${codeA.toLowerCase()} `,
    ),
  ).toEqual({
    state: "waiting",
  });
  expect(await memory.store.pairCodeStatus(tenant, tenant, codeB)).toEqual({
    state: "waiting",
  });
  expect(await memory.store.tenantForCode(codeA)).toBe(tenant);

  // Redeem only B via the real runner register route.
  const regB = await runner.request(
    new Request("http://xiongbao.test/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: codeB,
        deviceId: "dev-window-b",
        name: "Window B",
        keepsAccountsApart: true,
      }),
    }),
  );
  expect(regB.status).toBe(201);

  // B is used (row kept, second redeem rejected); A stays waiting and redeemable/cancellable.
  const entryB = memory.pairCodes.get(codeB);
  expect(entryB?.usedAt).not.toBeNull();
  expect(entryB?.deviceId).toBe("dev-window-b");
  const origBExpiry = entryB?.expiresAt.getTime();
  expect(await memory.store.tenantForCode(codeB)).toBeNull();
  expect(await memory.store.tenantForCode(codeA)).toBe(tenant);

  const replayRegB = await runner.request(
    new Request("http://xiongbao.test/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: codeB,
        deviceId: "dev-window-b-2",
        name: "Window B Replay",
        keepsAccountsApart: true,
      }),
    }),
  );
  expect(replayRegB.status).toBe(403);

  const statusA = await mine.request(
    new Request("http://xiongbao.test/pair/status", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: codeA }),
    }),
  );
  expect(statusA.status).toBe(200);
  expect(statusA.headers.get("cache-control")).toBe("no-store");
  expect(await statusA.json()).toEqual({ state: "waiting" });

  const statusB = await mine.request(
    new Request("http://xiongbao.test/pair/status", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: codeB }),
    }),
  );
  expect(statusB.status).toBe(200);
  expect(statusB.headers.get("cache-control")).toBe("no-store");
  expect(await statusB.json()).toEqual({
    state: "used",
    deviceId: "dev-window-b",
  });

  // Cancel A: empty 204, row retained with epoch expiry and usedAt=null; B & device untouched.
  const cancelA = await mine.request(
    new Request("http://xiongbao.test/pair/cancel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: ` ${codeA.toLowerCase()} ` }),
    }),
  );
  expect(cancelA.status).toBe(204);
  expect(await cancelA.text()).toBe("");
  const entryA = memory.pairCodes.get(codeA);
  expect(entryA).toBeDefined();
  expect(entryA?.usedAt).toBeNull();
  expect(entryA?.expiresAt.getTime()).toBe(0);
  expect(await memory.store.tenantForCode(codeA)).toBeNull();
  expect(
    await memory.store.redeemPairCode({
      code: codeA,
      deviceId: "dev-should-fail",
      name: "Blocked",
      platform: null,
    }),
  ).toBeNull();
  expect(await memory.store.pairCodeStatus(tenant, tenant, codeA)).toEqual({
    state: "unavailable",
  });

  // Cancelling already-used B returns 204 and preserves its spent metadata and device.
  const cancelB = await mine.request(
    new Request("http://xiongbao.test/pair/cancel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: codeB }),
    }),
  );
  expect(cancelB.status).toBe(204);
  expect(memory.pairCodes.get(codeB)?.usedAt).not.toBeNull();
  expect(memory.pairCodes.get(codeB)?.deviceId).toBe("dev-window-b");
  expect(memory.pairCodes.get(codeB)?.expiresAt.getTime()).toBe(origBExpiry);
  expect(memory.devices.has(`${tenant}/dev-window-b`)).toBe(true);
});

test("memoryDeviceStore enforces tenant, minter, null-minter, malformed-used, and expiry rules", async () => {
  const clock = { value: Date.UTC(2026, 11, 28, 10, 0, 0) };
  const memory = memoryDeviceStore({ now: () => clock.value });
  const tenantA = "mem-owner-a";
  const tenantB = "mem-owner-b";

  const waitingA = (await memory.store.mintPairCode(tenantA, tenantA)).code;
  const usedA = (await memory.store.mintPairCode(tenantA, tenantA)).code;
  await memory.store.redeemPairCode({
    code: usedA,
    deviceId: "dev-owner-a",
    name: "Owner A",
    platform: null,
  });

  // Cross-tenant attempts cannot inspect or cancel A's codes.
  expect(await memory.store.pairCodeStatus(tenantB, tenantB, waitingA)).toEqual(
    {
      state: "unavailable",
    },
  );
  expect(await memory.store.pairCodeStatus(tenantB, tenantB, usedA)).toEqual({
    state: "unavailable",
  });
  await memory.store.cancelPairCode(tenantB, tenantB, waitingA);
  expect(await memory.store.pairCodeStatus(tenantA, tenantA, waitingA)).toEqual(
    {
      state: "waiting",
    },
  );

  // Same tenant with a different minter cannot inspect or cancel A's code.
  expect(await memory.store.pairCodeStatus(tenantA, tenantB, waitingA)).toEqual(
    {
      state: "unavailable",
    },
  );
  await memory.store.cancelPairCode(tenantA, tenantB, waitingA);
  expect(await memory.store.pairCodeStatus(tenantA, tenantA, waitingA)).toEqual(
    {
      state: "waiting",
    },
  );

  // Legacy unattributed code and malformed used row (usedAt without deviceId) stay unavailable.
  const future = new Date(clock.value + 600_000);
  memory.pairCodes.set("AAAA2222", {
    tenantId: tenantA,
    mintedByUserId: null,
    expiresAt: future,
    usedAt: null,
    deviceId: null,
  });
  memory.pairCodes.set("BBBB3333", {
    tenantId: tenantA,
    mintedByUserId: tenantA,
    expiresAt: future,
    usedAt: new Date(clock.value),
    deviceId: null,
  });
  expect(
    await memory.store.pairCodeStatus(tenantA, tenantA, "AAAA2222"),
  ).toEqual({
    state: "unavailable",
  });
  await memory.store.cancelPairCode(tenantA, tenantA, "AAAA2222");
  expect(memory.pairCodes.get("AAAA2222")?.expiresAt.getTime()).toBe(
    future.getTime(),
  );
  expect(
    await memory.store.pairCodeStatus(tenantA, tenantA, "BBBB3333"),
  ).toEqual({
    state: "unavailable",
  });

  // Natural expiry: waiting 1 ms before TTL, unavailable at TTL, cancel does not overwrite expiresAt.
  const expiring = await memory.store.mintPairCode(tenantA, tenantA);
  clock.value = expiring.expiresAt.getTime() - 1;
  expect(
    await memory.store.pairCodeStatus(tenantA, tenantA, expiring.code),
  ).toEqual({ state: "waiting" });
  expect(await memory.store.tenantForCode(expiring.code)).toBe(tenantA);

  clock.value = expiring.expiresAt.getTime();
  expect(
    await memory.store.pairCodeStatus(tenantA, tenantA, expiring.code),
  ).toEqual({ state: "unavailable" });
  expect(await memory.store.tenantForCode(expiring.code)).toBeNull();
  expect(
    await memory.store.redeemPairCode({
      code: expiring.code,
      deviceId: "dev-late",
      name: "Late",
      platform: null,
    }),
  ).toBeNull();
  await memory.store.cancelPairCode(tenantA, tenantA, expiring.code);
  expect(memory.pairCodes.get(expiring.code)?.expiresAt.getTime()).toBe(
    expiring.expiresAt.getTime(),
  );
});

test("pendingPairCodes and cancelPendingPairCodes isolate own unused live codes and leave everything else intact", async () => {
  const clock = { value: Date.UTC(2026, 11, 28, 14, 0, 0) };
  const memory = memoryDeviceStore({ now: () => clock.value });
  const tenantA = "tenant-a";
  const tenantB = "tenant-b";

  const first = await memory.store.mintPairCode(tenantA, tenantA);
  clock.value += 1000;
  const second = await memory.store.mintPairCode(tenantA, tenantA);
  const used = await memory.store.mintPairCode(tenantA, tenantA);
  await memory.store.redeemPairCode({
    code: used.code,
    deviceId: "dev-kept",
    name: "Kept",
    platform: null,
  });
  const foreign = await memory.store.mintPairCode(tenantB, tenantB);
  memory.pairCodes.set("EXPPEND1", {
    tenantId: tenantA,
    mintedByUserId: tenantA,
    expiresAt: new Date(clock.value - 1),
    usedAt: null,
    deviceId: null,
  });
  memory.pairCodes.set("OTHMINT1", {
    tenantId: tenantA,
    mintedByUserId: tenantB,
    expiresAt: new Date(clock.value + 60_000),
    usedAt: null,
    deviceId: null,
  });
  memory.pairCodes.set("UNATTRB1", {
    tenantId: tenantA,
    mintedByUserId: null,
    expiresAt: new Date(clock.value + 60_000),
    usedAt: null,
    deviceId: null,
  });

  expect(await memory.store.pendingPairCodes(tenantA, tenantA)).toEqual({
    count: 2,
    latestExpiresAt: second.expiresAt,
  });
  expect(await memory.store.cancelPendingPairCodes(tenantA, tenantA)).toEqual({
    cancelled: 2,
  });
  expect(await memory.store.cancelPendingPairCodes(tenantA, tenantA)).toEqual({
    cancelled: 0,
  });
  expect(await memory.store.pendingPairCodes(tenantA, tenantA)).toEqual({
    count: 0,
    latestExpiresAt: null,
  });
  expect(
    await memory.store.pairCodeStatus(tenantA, tenantA, first.code),
  ).toEqual({
    state: "unavailable",
  });
  expect(
    await memory.store.pairCodeStatus(tenantA, tenantA, second.code),
  ).toEqual({
    state: "unavailable",
  });
  expect(
    await memory.store.pairCodeStatus(tenantA, tenantA, used.code),
  ).toEqual({
    state: "used",
    deviceId: "dev-kept",
  });
  expect(
    await memory.store.pairCodeStatus(tenantB, tenantB, foreign.code),
  ).toEqual({ state: "waiting" });
  expect(memory.pairCodes.get("OTHMINT1")?.expiresAt.getTime()).toBe(
    clock.value + 60_000,
  );
  expect(memory.pairCodes.get("UNATTRB1")?.expiresAt.getTime()).toBe(
    clock.value + 60_000,
  );
});
