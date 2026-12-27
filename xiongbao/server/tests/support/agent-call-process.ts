/**
 * A server process of its own answering `/api/agent-tools/call` against the test's database, for what a
 * restart forgets: the test starts it, stops it, and starts another. The vendor is a stub. It prints its port.
 */
import { createAgentProfileStore } from "../../src/agents/profile-store";
import { createApp } from "../../src/app";
import { createAuditStore } from "../../src/audit";
import { loadConfig } from "../../src/config";
import { createDatabase } from "../../src/db/client";
import { createPluginStore } from "../../src/plugins/store";
import { configureSignIn } from "../../src/xiongbao-account/sign-in";
import { TEST_POOL, testDatabaseUrl } from "./database";
import { testEnvironment } from "./environment";

const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const auditStore = createAuditStore(database);
configureSignIn({ database });
const unset = undefined;
const app = createApp(
  loadConfig(
    testEnvironment({
      KEY_ENCRYPTION_KEY: process.env.AGENT_CALL_KEY as string,
    }),
  ),
  ...([unset, unset, unset, unset, unset, unset, unset, unset] as const),
  createAgentProfileStore(
    database,
    new URL("https://managed.example.test/ag-ui"),
  ),
  unset,
  unset,
  auditStore,
  unset,
  createPluginStore({
    database,
    auditStore,
    credentials: { readSecret: async () => null } as never,
    encryptionKey: "x".repeat(44),
    policy: () => ({ mode: "enforce", deny: [], allow: ["true"] }),
    callVendor: async () => ({ text: "ledger line 42", isError: false }),
  }),
);
const { port } = Bun.serve({ port: 0, fetch: app.fetch });
console.log(`port ${port}`);
