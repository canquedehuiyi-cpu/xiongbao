/*
 * The person's own choice of theme, written only when they flip it (Settings, the account menu).
 * Nothing stored means they never chose, and the default is dark: the default skin's look
 * (「曜石纯黑」) is its dark theme.
 *
 * A new key, not the old `xiongbao-theme`: the app used to write that key on every load, so a
 * stored "light" there does not say anybody chose light, and reading it would keep everyone who
 * ever opened the app on the old default.
 */
export const THEME_STORAGE_KEY = "xiongbao-theme-choice";

export function parseStoredDarkTheme(value: string | null) {
  return value !== "light";
}

type ThemeEffects = {
  toggleRootClass: (name: string, force: boolean) => void;
  setRootColorScheme: (scheme: "dark" | "light") => void;
};

export function applyDarkTheme(dark: boolean, effects: ThemeEffects) {
  effects.toggleRootClass("dark", dark);
  // `index.html` sets this inline before paint, and an inline style outranks the palette.
  effects.setRootColorScheme(dark ? "dark" : "light");
}

/** Remembers a choice the person made. Never called for the default. */
export function rememberDarkTheme(
  dark: boolean,
  setStoredValue: (key: string, value: string) => void,
) {
  setStoredValue(THEME_STORAGE_KEY, dark ? "dark" : "light");
}
