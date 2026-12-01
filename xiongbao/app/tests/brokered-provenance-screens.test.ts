import { describe, expect, test } from "bun:test";
import { connectsPerPerson as assembleConnectsPerPerson } from "@/components/bot-profile/assemble";
import { connectsPerPerson as capabilityConnectsPerPerson } from "@/components/resources/capability-tabs";
import type { PluginServer, PluginsPage } from "@/lib/plugins/queries";

/*
 * 选用 Arcade 时应用行的 `provenance` 是 "arcade"。员工能力页、装配页原来只把 "composio" 当成 broker 应用，
 * Arcade 应用就不提示本人先连接自己的账号。两处现在和已连接的账号页一样，共用 `isBrokeredProvenance`。
 * （插件页的卡片与详情随能力 › 插件一起归档，Task 22，A52、X13。）
 */
const server = (
  provenance: string,
  authScheme: string | null = "OAUTH2",
): PluginServer =>
  ({
    id: `${provenance}-Gmail`,
    title: "Gmail",
    vendor: provenance,
    url: `${provenance}://Gmail`,
    summary: "",
    docsUrl: "",
    provenance,
    authScheme,
    tools: [],
    withdrawn: [],
  }) as unknown as PluginServer;

const page = (servers: PluginServer[]): PluginsPage =>
  ({ catalogue: [], servers, skills: [] }) as unknown as PluginsPage;

describe("an Arcade app on the capability and assembly screens", () => {
  test("the capability tabs and the assembly page ask the person to connect their own account first", () => {
    for (const connectsPerPerson of [
      capabilityConnectsPerPerson,
      assembleConnectsPerPerson,
    ]) {
      const arcade = server("arcade");
      expect(connectsPerPerson(arcade, page([arcade]))).toBe(true);
      const open = server("arcade", "NO_AUTH");
      expect(connectsPerPerson(open, page([open]))).toBe(false);
      const composio = server("composio");
      expect(connectsPerPerson(composio, page([composio]))).toBe(true);
    }
  });
});
