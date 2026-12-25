import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { connectAppRefusal } from "@xiongbao/shared/connect-prompt";
import { and, eq, inArray } from "drizzle-orm";
import { createBotReset } from "../src/agents/lifecycle-reset";
import { createAuditStore } from "../src/audit";
import { createCredentialStore } from "../src/credentials";
import { createDatabase } from "../src/db/client";
import { agents, revokedAccess, users } from "../src/db/schema/core";
import { agentProfiles } from "../src/db/schema/coworker";
import { memorySources, personalMemories } from "../src/db/schema/memory";
import { mcpServers, mcpTools } from "../src/db/schema/plugins";
import { createMemoryIngestion } from "../src/memory/ingestion";
import { createMemoryStore } from "../src/memory/store";
import { MemoryNotFoundError, MemoryRefusedError } from "../src/memory/types";
import { createPluginStore, PluginRefusedError } from "../src/plugins/store";
import { runAsTenant } from "../src/tenant/context";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const prefix = `memory-${randomUUID()}`;
const owner = `${prefix}-owner`;
const other = `${prefix}-other`;
const bot = `${prefix}-bot`;
const otherBot = `${prefix}-other-bot`;
const server = `${prefix}-connector`;
const ref = `${server}/read_documents`;
/**
 * Each person's memory is reached from their own requests, so whatever one of them does here runs in
 * their own tenant: the owner's Bot, grants and facts in theirs, the other person's Bot and reads in
 * theirs. The connector is the team's, as an administrator's add writes it (G01-E P10). Account rows,
 * the connector and the sweep after the file are the deployment's, as `platform`.
 */
const asOwner = <T>(fn: () => Promise<T>) => runAsTenant(owner, fn);
const asOther = <T>(fn: () => Promise<T>) => runAsTenant(other, fn);
let vendorText =
  '[{"id":"doc1","text":"Project launch is Tuesday","title":"Roadmap"}]';
let vendorError = false;
/** Thrown by the vendor instead of answering, when set: how a refused call reaches a sync. */
let vendorThrows: Error | null = null;
const calls: { actorId?: string; botId?: string }[] = [];
const plugins = createPluginStore({
  database,
  auditStore: createAuditStore(database),
  credentials: createCredentialStore(database),
  encryptionKey: Buffer.alloc(32, 7).toString("base64"),
  policy: () => ({ mode: "enforce", deny: [], allow: ["true"] }),
  callVendor: async (connection) => {
    calls.push(connection);
    if (vendorThrows) throw vendorThrows;
    return { text: vendorText, isError: vendorError };
  },
});
const store = createMemoryStore(database);
const ingestion = createMemoryIngestion({ store, plugins });
beforeAll(async () => {
  await runAsTenant("platform", () =>
    database.insert(users).values([
      // As the person typed it: a ban is written against the lower-case address.
      { id: owner, email: `${owner}@Example.test` },
      { id: other, email: `${other}@example.test` },
    ]),
  );
  await asOther(async () => {
    await database.insert(agents).values({
      id: otherBot,
      name: "Other memory Bot",
      type: "remote_ag_ui",
      configuration: {},
    });
    await database.insert(agentProfiles).values({
      agentId: otherBot,
      ownerUserId: other,
      title: "Other Bot",
      roleDescription: "Assist",
      avatarSeed: otherBot,
      visibility: "private",
    });
  });
  // The connector as an administrator's add leaves it: the team's server and tools (G01-E P10; a
  // person's frame can no longer write either, 0127).
  await runAsTenant("platform", async () => {
    await database.insert(mcpServers).values({
      tenantId: "team",
      id: server,
      title: "Memory connector",
      vendor: "Fixture",
      url: "https://memory.example.test/mcp",
      provenance: "custom",
    });
    await database.insert(mcpTools).values([
      {
        tenantId: "team",
        serverId: server,
        name: "read_documents",
        effect: "read",
        inputSchema: {},
      },
      {
        tenantId: "team",
        serverId: server,
        name: "write_document",
        effect: "write",
        inputSchema: {},
      },
    ]);
  });
  await asOwner(async () => {
    await database.insert(agents).values({
      id: bot,
      name: "Memory Bot",
      type: "built_in",
      configuration: {},
    });
    await database.insert(agentProfiles).values({
      agentId: bot,
      ownerUserId: owner,
      title: "Memory Bot",
      roleDescription: "Assist",
      avatarSeed: bot,
      visibility: "private",
    });
    await plugins.grant("mcp", ref, bot, owner);
    await plugins.grant("mcp", `${server}/write_document`, bot, owner);
  });
});
afterAll(async () => {
  await runAsTenant("platform", async () => {
    await database.delete(users).where(inArray(users.id, [owner, other]));
    await database.delete(agents).where(inArray(agents.id, [bot, otherBot]));
    await database.delete(mcpServers).where(eq(mcpServers.id, server));
  });
  await database.$client.close();
});
async function source() {
  vendorError = false;
  vendorText =
    '[{"id":"doc1","text":"Project launch is Tuesday","title":"Roadmap"}]';
  return (
    await ingestion.createSource(owner, {
      agentId: bot,
      toolRef: ref,
      title: "Project files",
      args: {},
    })
  ).source;
}
test("facts are owner scoped on list, edit and delete", () =>
  asOwner(async () => {
    const fact = await store.create(owner, { content: "Private preference" });
    /*
     * Two barriers, each proved on its own. From the other person's own tenant row-level security
     * already hides the fact; from the owner's frame the row is visible, so only the store's owner
     * check refuses it. Asked from the other tenant alone, a store that dropped that check would pass.
     */
    for (const frame of [asOther, asOwner]) {
      expect(
        (await frame(() => store.list(other))).some(
          (row) => row.id === fact.id,
        ),
      ).toBe(false);
      await expect(
        frame(() => store.update(other, fact.id, { content: "stolen" })),
      ).rejects.toBeInstanceOf(MemoryNotFoundError);
      await expect(
        frame(() => store.remove(other, fact.id)),
      ).rejects.toBeInstanceOf(MemoryNotFoundError);
    }
  }));
test("manual edit and disable change the next selected context", () =>
  asOwner(async () => {
    const fact = await store.create(owner, { content: "Rare first fact" });
    await store.update(owner, fact.id, { content: "Rare revised fact" });
    expect(await ingestion.contextFor(owner, bot)).toContain(
      "Rare revised fact",
    );
    await store.update(owner, fact.id, { enabled: false });
    expect(await ingestion.contextFor(owner, bot)).not.toContain(
      "Rare revised fact",
    );
  }));
test("forget removes manual facts immediately", () =>
  asOwner(async () => {
    const fact = await store.create(owner, {
      content: "Forgotten unique fact",
    });
    await store.remove(owner, fact.id);
    expect(await ingestion.contextFor(owner, bot)).not.toContain(
      "Forgotten unique fact",
    );
  }));
test("opted-in connector uses actual plugin authority and execution", () =>
  asOwner(async () => {
    const value = await source();
    expect(calls.at(-1)?.actorId).toBe(owner);
    expect(calls.at(-1)?.botId).toBe(bot);
    expect(value.syncStatus).toBe("succeeded");
    expect(await ingestion.contextFor(owner, bot)).toContain(
      "Project launch is Tuesday",
    );
    expect(
      await asOther(() => ingestion.contextFor(other, otherBot)),
    ).not.toContain("Project launch is Tuesday");
  }));
test("changed connector content updates the same row without duplicates", () =>
  asOwner(async () => {
    const value = await source();
    const before = (await store.list(owner)).find(
      (row) => row.sourceId === value.id,
    );
    // The first sync has to have written a row, or "the same row" below is `undefined === undefined`
    // and the assertion passes on a store that wrote nothing at all.
    if (!before) throw new Error("the first sync wrote no row for this source");
    vendorText =
      '[{"id":"doc1","text":"Project launch moved to Friday","title":"Roadmap"}]';
    await ingestion.sync(owner, value.id);
    const rows = (await store.list(owner)).filter(
      (row) => row.sourceId === value.id,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(before.id);
    const content = rows[0]?.content;
    if (typeof content !== "string")
      throw new Error("the re-synced row carried no content");
    expect(content).toContain("Friday");
  }));
test("disabled source is absent even while its imported facts remain stored", () =>
  asOwner(async () => {
    const value = await source();
    await store.setSourceEnabled(owner, value.id, false);
    expect(
      (await ingestion.recall(owner, bot)).some(
        (row) => row.sourceId === value.id,
      ),
    ).toBe(false);
  }));
test("deleted imported fact cannot resurrect during the next sync", () =>
  asOwner(async () => {
    const value = await source();
    const fact = (await store.list(owner)).find(
      (row) => row.sourceId === value.id,
    );
    if (!fact) throw new Error("Expected imported memory.");
    await store.remove(owner, fact.id);
    vendorText = '[{"id":"doc1","text":"Updated deleted fact"}]';
    await ingestion.sync(owner, value.id);
    expect((await store.list(owner)).some((row) => row.id === fact.id)).toBe(
      false,
    );
  }));
test("a person's edit survives later connector changes", () =>
  asOwner(async () => {
    const value = await source();
    const fact = (await store.list(owner)).find(
      (row) => row.sourceId === value.id,
    );
    if (!fact) throw new Error("Expected imported memory.");
    await store.update(owner, fact.id, { content: "My corrected roadmap" });
    vendorText = '[{"id":"doc1","text":"Vendor changed roadmap"}]';
    await ingestion.sync(owner, value.id);
    expect(
      (await store.list(owner)).find((row) => row.id === fact.id)?.content,
    ).toBe("My corrected roadmap");
  }));
test("write tools and another person's Bot cannot become ambient sources", () =>
  asOwner(async () => {
    await expect(
      ingestion.createSource(owner, {
        agentId: bot,
        toolRef: `${server}/write_document`,
        title: "unsafe",
        args: {},
      }),
    ).rejects.toBeInstanceOf(MemoryRefusedError);
    await expect(
      ingestion.createSource(owner, {
        agentId: otherBot,
        toolRef: ref,
        title: "stolen",
        args: {},
      }),
    ).rejects.toBeInstanceOf(MemoryRefusedError);
  }));
test("revoked grants immediately remove retrieval and expose source error", () =>
  asOwner(async () => {
    const value = await source();
    await plugins.revoke("mcp", ref, bot, owner);
    expect(
      (await ingestion.recall(owner, bot)).some(
        (row) => row.sourceId === value.id,
      ),
    ).toBe(false);
    expect((await store.getSource(owner, value.id)).syncError).toContain(
      "no longer has access",
    );
    await plugins.grant("mcp", ref, bot, owner);
  }));
test("vendor failure hides stale source facts and records a visible error", () =>
  asOwner(async () => {
    const value = await source();
    vendorError = true;
    await expect(ingestion.sync(owner, value.id)).rejects.toBeInstanceOf(
      MemoryRefusedError,
    );
    expect(
      (await ingestion.recall(owner, bot)).some(
        (row) => row.sourceId === value.id,
      ),
    ).toBe(false);
    expect((await store.getSource(owner, value.id)).syncStatus).toBe("error");
    vendorError = false;
  }));
test("a refusal carrying an app card is said for the sources page, not stored raw", () =>
  asOwner(async () => {
    const value = await source();
    vendorThrows = new PluginRefusedError(
      connectAppRefusal({
        serverId: server,
        title: "Docs",
        message:
          "Your Docs account is no longer connected at the vendor. Reconnect it and ask again.",
        reason: "reconnect",
      }),
      null,
    );
    try {
      await expect(ingestion.sync(owner, value.id)).rejects.toBeInstanceOf(
        PluginRefusedError,
      );
      const { syncError } = await store.getSource(owner, value.id);
      expect(syncError).toBe(
        "Your Docs account needs reconnecting. Reconnect it under Connections, then sync again.",
      );
      expect(syncError).not.toContain("[connect-app]");
    } finally {
      vendorThrows = null;
    }
  }));
test("source leases prevent competing connector calls", () =>
  asOwner(async () => {
    const value = await source();
    const results = await Promise.all([
      store.claimSync(owner, value.id),
      store.claimSync(owner, value.id),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    await store.failSync(owner, value.id, "Test lease released");
  }));
test("a banned person's source is not read when it falls due, and keeps its settings for when they are back", async () => {
  const value = await asOwner(async () => {
    const created = await source();
    await database
      .update(memorySources)
      .set({ nextSyncAt: new Date(0) })
      .where(eq(memorySources.id, created.id));
    return store.getSource(owner, created.id);
  });
  // Somebody else's, due as well: one person's ban is nobody else's.
  const others = await asOther(async () => {
    const [row] = await database
      .insert(memorySources)
      .values({
        id: randomUUID(),
        ownerUserId: other,
        agentId: otherBot,
        title: "Other roadmap",
        toolRef: ref,
        nextSyncAt: new Date(0),
      })
      .returning();
    return row?.id;
  });
  /** What the timer would take up of these two people's. */
  const due = async () =>
    (await runAsTenant("platform", () => store.dueSources(10)))
      .filter((row) => [owner, other].includes(row.ownerUserId))
      .map((row) => row.id);
  const email = `${owner}@Example.test`.toLowerCase();
  const reads = calls.length;
  await runAsTenant("platform", () =>
    database.insert(revokedAccess).values({ email, revokedBy: prefix }),
  );
  try {
    expect(await due()).toEqual([others as string]);
    // Banned while the pass was reading somebody else's: the claim just before the app is asked says no.
    expect(await asOwner(() => store.claimSync(owner, value.id))).toBeNull();
    await expect(
      asOwner(() => ingestion.sync(owner, value.id)),
    ).rejects.toBeInstanceOf(MemoryRefusedError);
    expect(calls.length).toBe(reads);
    expect(await asOwner(() => store.getSource(owner, value.id))).toEqual(
      value,
    );
  } finally {
    await runAsTenant("platform", () =>
      database.delete(revokedAccess).where(eq(revokedAccess.email, email)),
    );
  }

  expect(await due()).toContain(value.id);
  await asOwner(() => ingestion.sync(owner, value.id));
  expect(calls.length).toBe(reads + 1);
});
test("removing a source deletes its imported records", () =>
  asOwner(async () => {
    const value = await source();
    await store.removeSource(owner, value.id);
    expect(
      await database
        .select()
        .from(personalMemories)
        .where(
          and(
            eq(personalMemories.ownerUserId, owner),
            eq(personalMemories.sourceId, value.id),
          ),
        ),
    ).toHaveLength(0);
  }));
test("a resync of a healthy source keeps its facts in recall while it runs", () =>
  asOwner(async () => {
    const value = await source();
    expect(await store.claimSync(owner, value.id)).not.toBeNull();
    expect(
      (await ingestion.recall(owner, bot)).some(
        (row) => row.sourceId === value.id,
      ),
    ).toBe(true);
    // A source whose last sync failed stays hidden while it retries, as above.
    await store.failSync(owner, value.id, "Vendor unavailable");
    await database
      .update(memorySources)
      .set({ nextSyncAt: new Date(0) })
      .where(eq(memorySources.id, value.id));
    expect(await store.claimSync(owner, value.id)).not.toBeNull();
    expect(
      (await ingestion.recall(owner, bot)).some(
        (row) => row.sourceId === value.id,
      ),
    ).toBe(false);
    await store.failSync(owner, value.id, "Test lease released");
  }));
test("recall reaches this Bot's memories however many other Bots' are newer", () =>
  asOwner(async () => {
    const mine = randomUUID();
    await database.insert(personalMemories).values({
      id: mine,
      ownerUserId: owner,
      content: "The quarterly review is in the Lisbon office",
      provenance: "Read from Docs",
      formedBy: "bot",
      formedByAgentId: bot,
    });
    // Six hundred newer memories formed by another Bot for the same person.
    await database.insert(personalMemories).values(
      Array.from({ length: 600 }, (_, index) => ({
        id: randomUUID(),
        ownerUserId: owner,
        content: `Other Bot fact ${index}`,
        provenance: "Read elsewhere",
        formedBy: "bot" as const,
        formedByAgentId: otherBot,
        updatedAt: new Date(Date.now() + 60_000 + index),
      })),
    );
    try {
      const found = await ingestion.recall(owner, bot, "lisbon");
      expect(found.map((row) => row.id)).toEqual([mine]);
    } finally {
      await database
        .delete(personalMemories)
        .where(
          and(
            eq(personalMemories.ownerUserId, owner),
            inArray(personalMemories.formedByAgentId, [bot, otherBot]),
          ),
        );
    }
  }));
test("the same fact formed at once by two runs is stored once", () =>
  asOwner(async () => {
    const content = `Concurrent fact ${randomUUID()}`;
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        store.formMemory(owner, {
          agentId: bot,
          content,
          sourceApp: "Docs",
          sourceRef: ref,
        }),
      ),
    );
    const rows = await database
      .select({ id: personalMemories.id })
      .from(personalMemories)
      .where(
        and(
          eq(personalMemories.ownerUserId, owner),
          eq(personalMemories.content, content),
        ),
      );
    expect(rows).toHaveLength(1);
    expect(new Set(results.map((result) => result.id)).size).toBe(1);
    expect(results.filter((result) => !result.duplicate)).toHaveLength(1);
  }));

test("the same fact formed by two Bots is kept for each, and each recalls only its own", () =>
  asOwner(async () => {
    const content = `Two-Bot fact ${randomUUID()}`;
    try {
      const first = await store.formMemory(owner, {
        agentId: bot,
        content,
        sourceApp: "Docs",
      });
      const second = await store.formMemory(owner, {
        agentId: otherBot,
        content,
        sourceApp: "Docs",
      });
      expect(first.duplicate).toBe(false);
      expect(second).toMatchObject({ duplicate: false, forgotten: false });
      expect(second.id).not.toBe(first.id);
      // The same Bot forming it again is still a duplicate of its own row.
      expect(
        await store.formMemory(owner, {
          agentId: otherBot,
          content,
          sourceApp: "Docs",
        }),
      ).toEqual({ id: second.id, duplicate: true, forgotten: false });
      const term = content.slice(-12);
      expect(
        (await ingestion.recall(owner, bot, term)).map((row) => row.id),
      ).toEqual([first.id]);
      expect(
        (await ingestion.recall(owner, otherBot, term)).map((row) => row.id),
      ).toEqual([second.id]);
    } finally {
      await database
        .delete(personalMemories)
        .where(eq(personalMemories.content, content));
    }
  }));

test("a fact the person forgot from one Bot is not formed again by another", () =>
  asOwner(async () => {
    const content = `Forgotten fact ${randomUUID()}`;
    const later = `Forgotten later ${randomUUID()}`;
    const formed: string[] = [];
    const form = async (agentId: string, text: string) => {
      const result = await store.formMemory(owner, {
        agentId,
        content: text,
        sourceApp: "Docs",
      });
      formed.push(result.id);
      return result;
    };
    try {
      const first = await form(bot, content);
      await store.remove(owner, first.id);
      expect(await form(otherBot, content)).toEqual({
        id: first.id,
        duplicate: true,
        forgotten: true,
      });
      // Also when the other Bot had already formed it before the person forgot the first copy.
      const mine = await form(bot, later);
      await form(otherBot, later);
      await store.remove(owner, mine.id);
      expect(await form(otherBot, later)).toEqual({
        id: mine.id,
        duplicate: true,
        forgotten: true,
      });
    } finally {
      // A forgotten row keeps no content, so it is found by id.
      await database
        .delete(personalMemories)
        .where(inArray(personalMemories.id, formed));
    }
  }));

test("resetting one Bot leaves another Bot's copy of the same fact", () =>
  asOwner(async () => {
    const content = `Reset fact ${randomUUID()}`;
    const reset = createBotReset({
      database,
      softDeleteChannel: async () => {},
    });
    try {
      await store.formMemory(owner, {
        agentId: bot,
        content,
        sourceApp: "Docs",
      });
      const kept = await store.formMemory(owner, {
        agentId: otherBot,
        content,
        sourceApp: "Docs",
      });
      await reset.execute({ id: owner, role: "user" }, bot);
      const rows = await database
        .select({
          id: personalMemories.id,
          agentId: personalMemories.formedByAgentId,
        })
        .from(personalMemories)
        .where(eq(personalMemories.content, content));
      expect(rows).toEqual([{ id: kept.id, agentId: otherBot }]);
    } finally {
      await database
        .delete(personalMemories)
        .where(eq(personalMemories.content, content));
    }
  }));

test("a memory formed from a correction keeps its source, count and what it replaces", () =>
  asOwner(async () => {
    const old = `Corrected old fact ${randomUUID()}`;
    const content = `Corrected new fact ${randomUUID()}`;
    const formed: string[] = [];
    try {
      const target = await store.formMemory(owner, {
        agentId: bot,
        content: old,
        sourceApp: "Docs",
      });
      formed.push(target.id);
      const correction = await store.formMemory(owner, {
        agentId: bot,
        content,
        sourceApp: "Docs",
        fromCorrection: true,
        correctionCount: 1,
        replacesId: target.id,
      });
      formed.push(correction.id);
      const row = (await store.list(owner)).find(
        (memory) => memory.id === correction.id,
      );
      expect(row).toMatchObject({
        fromCorrection: true,
        correctionCount: 1,
        replacesId: target.id,
      });
    } finally {
      await database
        .delete(personalMemories)
        .where(inArray(personalMemories.id, formed));
    }
  }));

test("a memory formed without correction fields reads back as no correction", () =>
  asOwner(async () => {
    const content = `Plain formed fact ${randomUUID()}`;
    try {
      const formed = await store.formMemory(owner, {
        agentId: bot,
        content,
        sourceApp: "Docs",
      });
      const row = (await store.list(owner)).find(
        (memory) => memory.id === formed.id,
      );
      expect(row).toMatchObject({
        fromCorrection: false,
        correctionCount: 0,
        replacesId: null,
      });
    } finally {
      await database
        .delete(personalMemories)
        .where(eq(personalMemories.content, content));
    }
  }));

test("bumpCorrection counts one more correction, and only for the memory's owner", () =>
  asOwner(async () => {
    const content = `Bumped correction ${randomUUID()}`;
    try {
      const formed = await store.formMemory(owner, {
        agentId: bot,
        content,
        sourceApp: "Docs",
        fromCorrection: true,
        correctionCount: 1,
      });
      const read = async () => {
        const [row] = await database
          .select({
            count: personalMemories.correctionCount,
            updatedAt: personalMemories.updatedAt,
          })
          .from(personalMemories)
          .where(eq(personalMemories.id, formed.id));
        if (!row) throw new Error("the formed memory is gone");
        return row;
      };
      const before = await read();
      await store.bumpCorrection(owner, formed.id);
      const after = await read();
      expect(after.count).toBe(2);
      expect(after.updatedAt.getTime()).toBeGreaterThanOrEqual(
        before.updatedAt.getTime(),
      );
      // Another person's id for the same row changes nothing, from either frame.
      await store.bumpCorrection(other, formed.id);
      await asOther(() => store.bumpCorrection(other, formed.id));
      expect(await read()).toEqual(after);
    } finally {
      await database
        .delete(personalMemories)
        .where(eq(personalMemories.content, content));
    }
  }));

test("confirming a correction retires what it replaces through the delete path, and records it", () =>
  asOwner(async () => {
    const formed: string[] = [];
    const form = async (content: string, extra: Record<string, unknown>) => {
      const result = await store.formMemory(owner, {
        agentId: bot,
        content,
        sourceApp: "对话（自动记下）",
        ...extra,
      });
      formed.push(result.id);
      return result;
    };
    try {
      const old = await form(`周报用 Word 写 ${randomUUID()}`, {});
      const [oldRow] = await database
        .select()
        .from(personalMemories)
        .where(eq(personalMemories.id, old.id));
      const correction = await form(`周报用 Excel 写 ${randomUUID()}`, {
        fromCorrection: true,
        correctionCount: 1,
        replacesId: old.id,
      });
      const another = await form(`周报用 Numbers 写 ${randomUUID()}`, {
        fromCorrection: true,
        correctionCount: 1,
        replacesId: old.id,
      });
      const confirmed = await store.update(owner, correction.id, {
        reviewState: "confirmed",
      });
      const rows = await database
        .select()
        .from(personalMemories)
        .where(inArray(personalMemories.id, formed));
      const byId = new Map(rows.map((row) => [row.id, row]));
      // Retired the way a person's delete retires it: a tombstone with no content.
      expect(byId.get(old.id)).toMatchObject({ content: "", enabled: false });
      expect(byId.get(old.id)?.deletedAt).toBeInstanceOf(Date);
      // The new memory keeps what it replaced.
      expect(confirmed.provenance).toContain(oldRow?.content ?? "missing");
      expect(byId.get(correction.id)?.provenance).toBe(confirmed.provenance);
      // Nothing points at the retired memory any more.
      expect(byId.get(correction.id)).toMatchObject({ replacesId: null });
      expect(byId.get(another.id)).toMatchObject({ replacesId: null });
    } finally {
      await database
        .delete(personalMemories)
        .where(inArray(personalMemories.id, formed));
    }
  }));

test("forgetting a correction leaves what it would have replaced", () =>
  asOwner(async () => {
    const content = `Kept old fact ${randomUUID()}`;
    const formed: string[] = [];
    try {
      const old = await store.formMemory(owner, {
        agentId: bot,
        content,
        sourceApp: "Docs",
      });
      formed.push(old.id);
      const correction = await store.formMemory(owner, {
        agentId: bot,
        content: `Corrected fact ${randomUUID()}`,
        sourceApp: "Docs",
        fromCorrection: true,
        correctionCount: 1,
        replacesId: old.id,
      });
      formed.push(correction.id);
      await store.remove(owner, correction.id);
      const [kept] = await database
        .select()
        .from(personalMemories)
        .where(eq(personalMemories.id, old.id));
      expect(kept).toMatchObject({ content, deletedAt: null, enabled: true });
    } finally {
      await database
        .delete(personalMemories)
        .where(inArray(personalMemories.id, formed));
    }
  }));

test("a memory the person wrote is retired too once they confirm the correction that replaces it", () =>
  asOwner(async () => {
    const formed: string[] = [];
    try {
      const old = await store.create(owner, {
        content: `Person's own old fact ${randomUUID()}`,
      });
      formed.push(old.id);
      const correction = await store.formMemory(owner, {
        agentId: bot,
        content: `Person's correction ${randomUUID()}`,
        sourceApp: "Docs",
        fromCorrection: true,
        correctionCount: 1,
        replacesId: old.id,
      });
      formed.push(correction.id);
      // Editing a pending memory confirms it too.
      const edited = await store.update(owner, correction.id, {
        content: `Person's edited correction ${randomUUID()}`,
      });
      expect(edited.reviewState).toBe("edited");
      const [retired] = await database
        .select()
        .from(personalMemories)
        .where(eq(personalMemories.id, old.id));
      expect(retired?.deletedAt).toBeInstanceOf(Date);
      expect(edited.provenance).toContain(old.content);
    } finally {
      await database
        .delete(personalMemories)
        .where(inArray(personalMemories.id, formed));
    }
  }));
