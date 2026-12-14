import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  applyDarkTheme,
  parseStoredDarkTheme,
  rememberDarkTheme,
  THEME_STORAGE_KEY,
} from "../src/lib/theme";

describe("theme preference", () => {
  test("dark is the default; only a stored light choice turns it off", () => {
    expect(parseStoredDarkTheme("dark")).toBe(true);
    expect(parseStoredDarkTheme("light")).toBe(false);
    expect(parseStoredDarkTheme(null)).toBe(true);
    expect(parseStoredDarkTheme("anything else")).toBe(true);
  });

  test("applying a theme stores nothing, so the default never turns into a choice", () => {
    const toggles: Array<[string, boolean]> = [];
    const schemes: Array<string> = [];

    applyDarkTheme(false, {
      toggleRootClass: (name, force) => toggles.push([name, force]),
      setRootColorScheme: (scheme) => schemes.push(scheme),
    });

    expect(toggles).toEqual([["dark", false]]);
    expect(schemes).toEqual(["light"]);
  });

  test("a person's own choice is remembered under the new key", () => {
    const writes: Array<[string, string]> = [];
    rememberDarkTheme(false, (key, value) => writes.push([key, value]));
    rememberDarkTheme(true, (key, value) => writes.push([key, value]));
    expect(THEME_STORAGE_KEY).toBe("xiongbao-theme-choice");
    expect(writes).toEqual([
      [THEME_STORAGE_KEY, "light"],
      [THEME_STORAGE_KEY, "dark"],
    ]);
  });

  test("the pre-paint script in index.html reads the same key with the same default", () => {
    const html = readFileSync(
      new URL("../index.html", import.meta.url),
      "utf8",
    );
    expect(html).toContain(`read("${THEME_STORAGE_KEY}") !== "light"`);
  });
});

describe("color scheme", () => {
  const styles = readFileSync(
    new URL("../src/theme.css", import.meta.url),
    "utf8",
  );

  test("both themes tell the browser which one they are", () => {
    expect(styles).toMatch(/:root\s*\{[\s\S]*?color-scheme:\s*light/);
    expect(styles).toMatch(/\.dark\s*\{[\s\S]*?color-scheme:\s*dark/);
  });

  // The Recorder's pages import theme.css too, so the chat's own rules live in styles.css.
  test("the shared theme carries no chat-only rule", () => {
    expect(styles).not.toContain("tool-line");
    expect(styles).not.toContain("websandbox");
    const app = readFileSync(
      new URL("../src/styles.css", import.meta.url),
      "utf8",
    );
    expect(app).toContain(".tool-line-running");
    expect(app).toContain("iframe.websandbox__frame");
  });
});
