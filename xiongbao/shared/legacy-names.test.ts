import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { OLD_PRODUCT, OLD_PRODUCT_LOWER } from "../scripts/brand/guard/words";
import { auditActionWords } from "./audit-words";
import {
  LEGACY_COMPOSIO_CONFIG_SUFFIX,
  LEGACY_NATIVE_APP_SCHEME,
  LEGACY_PRIVATE_SHARE_TOOL_REF,
  LEGACY_SYSTEM_MARKER_PREFIX,
  LEGACY_TENANT_PACKAGE_DIRECTORY,
  LEGACY_TOOL_REF_PREFIX,
} from "./legacy-names";
import { rot13 } from "./rot13";
import { isSystemMarker, isXiongBaoActor } from "./xiongbao-actor";

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

/*
 * Each kept value decodes to exactly what the source spelled before it was encoded: the hash of the old
 * literal is pinned here, so a value that drifts by one character fails, though neither side spells it.
 */
describe("kept values decode to the spellings stored data carries", () => {
  test.each([
    [
      "tool ref prefix",
      LEGACY_TOOL_REF_PREFIX,
      "cd0d25ab5946c9065d7f0ab4f5d2eb169ddda1795ae53e5567b7fd80deb0863b",
    ],
    [
      "private-share tool ref",
      LEGACY_PRIVATE_SHARE_TOOL_REF,
      "7e96475bf85ae18b5cb5b63043bbe428f761bad78656e17452c9ae8bd88426a7",
    ],
    [
      "system marker prefix",
      LEGACY_SYSTEM_MARKER_PREFIX,
      "3e0faacfc146e9773f6c516243c2fdd42d63c6dc83b86b4c97acd625e5bc2ed3",
    ],
    [
      "native app scheme",
      LEGACY_NATIVE_APP_SCHEME,
      "2b23230ea10470a26583fbec720b82a72e509f7905bf96afdd03721981c0f082",
    ],
    [
      "Composio config suffix",
      LEGACY_COMPOSIO_CONFIG_SUFFIX,
      "da925c3c0d44c2478e0b455f5e422cfeada9106753056b2ac1b5aca6ed6553f8",
    ],
    [
      "tenant package directory",
      LEGACY_TENANT_PACKAGE_DIRECTORY,
      "5d56d0245c9635ae549b1f126f26c94e565cf4316f03a179464141118055cd5e",
    ],
  ])("%s", (_name, value, hash) => {
    expect(sha256(value)).toBe(hash);
  });

  test("the values kept for older data are in the shapes stored data used", () => {
    expect(LEGACY_TOOL_REF_PREFIX).toBe(`${OLD_PRODUCT_LOWER}/`);
    expect(LEGACY_PRIVATE_SHARE_TOOL_REF).toBe(
      `${OLD_PRODUCT_LOWER}/share_private_information`,
    );
    expect(LEGACY_SYSTEM_MARKER_PREFIX).toBe(`${OLD_PRODUCT_LOWER}:`);
    expect(LEGACY_NATIVE_APP_SCHEME).toBe(`${OLD_PRODUCT_LOWER}mobile://`);
    expect(LEGACY_COMPOSIO_CONFIG_SUFFIX).toBe(`(${OLD_PRODUCT})`);
  });
});

describe("rot13", () => {
  test("is its own inverse and leaves everything but Latin letters alone", () => {
    const text = "Abc-XYZ_09:/(熊宝) zz";
    expect(rot13(text)).toBe("Nop-KLM_09:/(熊宝) mm");
    expect(rot13(rot13(text))).toBe(text);
  });
});

describe("the readers still recognise the kept values", () => {
  test("an audit row's actor under the earlier system prefix reads as the product itself", () => {
    expect(isSystemMarker(`${OLD_PRODUCT_LOWER}:always-on`)).toBe(true);
    expect(isXiongBaoActor(`${OLD_PRODUCT_LOWER}:personal-defaults`)).toBe(
      true,
    );
    expect(isSystemMarker("xiongbao:always-on")).toBe(true);
    expect(isSystemMarker(`${OLD_PRODUCT_LOWER}x:always-on`)).toBe(false);
    expect(isSystemMarker("person:always-on")).toBe(false);
  });

  test("an audit row naming the private-share tool by its earlier ref reads as it did", () => {
    expect(auditActionWords(LEGACY_PRIVATE_SHARE_TOOL_REF)).toBe(
      "分享私密信息",
    );
    expect(auditActionWords("xiongbao/share_private_information")).toBe(
      "分享私密信息",
    );
  });
});
