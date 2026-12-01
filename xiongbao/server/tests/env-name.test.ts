import { describe, expect, test } from "bun:test";
import { OLD_ENV_PREFIX } from "../../scripts/brand/guard/words";
import { envName } from "../../shared/env-name";
import { loadConfig } from "../src/config";

const environment = {
  DATABASE_URL: "postgres://xiongbao:xiongbao@127.0.0.1:5432/xiongbao",
  KEY_ENCRYPTION_KEY: "eGlvbmdiYW8tcHJvZHVjdGlvbi10ZXN0LWtleS0zMjM=",
  XIONGBAO_SINGLE_USER: "true",
};

function refusal(overrides: Record<string, string>): string {
  try {
    loadConfig({ ...environment, ...overrides });
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("loadConfig accepted a value it should have refused");
}

describe("envName", () => {
  test("puts the XIONGBAO_ prefix on a suffix", () => {
    expect(envName("PUBLIC_URL")).toBe("XIONGBAO_PUBLIC_URL");
  });

  test("a start-up refusal for a bad value names the setting by its name", () => {
    const message = refusal({ XIONGBAO_BROKER_PROVIDER: "not-a-provider" });
    expect(message).toContain("XIONGBAO_BROKER_PROVIDER");
    expect(message).not.toContain(OLD_ENV_PREFIX);
  });
});

describe("a setting under the retired prefix", () => {
  const snapshot = (overrides: Record<string, string> = {}) =>
    JSON.parse(JSON.stringify(loadConfig({ ...environment, ...overrides })));

  test("is not read: the configuration is the one with the setting unset", () => {
    expect(
      snapshot({ XIONGBAO_BROKER_PROVIDER: "composio" }).brokerProvider,
    ).toBe("composio");
    const old = snapshot({
      [`${OLD_ENV_PREFIX}BROKER_PROVIDER`]: "composio",
      [`${OLD_ENV_PREFIX}MAX_PARALLEL_CARDS`]: "7",
    });
    expect(old.brokerProvider).toBeUndefined();
    expect(old).toEqual(snapshot());
  });

  test("is not checked either: a value the new name would refuse starts nothing and stops nothing", () => {
    expect(() =>
      loadConfig({
        ...environment,
        [`${OLD_ENV_PREFIX}BROKER_PROVIDER`]: "not-a-provider",
      }),
    ).not.toThrow();
  });
});
