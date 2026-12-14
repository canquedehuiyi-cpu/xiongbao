import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useState,
} from "react";
import { readStored } from "@/lib/storage-migrate";
import {
  applyDarkTheme,
  parseStoredDarkTheme,
  rememberDarkTheme,
  THEME_STORAGE_KEY,
} from "@/lib/theme";

type ThemeContextValue = {
  dark: boolean;
  setDark: (dark: boolean) => void;
};

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [dark, setDarkState] = useState(() =>
    parseStoredDarkTheme(readStored(THEME_STORAGE_KEY)),
  );

  // Only a person's own flip is stored; the default stays unstored so a later default can change it.
  const setDark = useCallback((next: boolean) => {
    try {
      rememberDarkTheme(next, (key, value) =>
        window.localStorage.setItem(key, value),
      );
    } catch {
      // localStorage throws in some privacy modes; the theme still applies for this visit.
    }
    setDarkState(next);
  }, []);

  useEffect(() => {
    applyDarkTheme(dark, {
      toggleRootClass: (name, force) =>
        document.documentElement.classList.toggle(name, force),
      setRootColorScheme: (scheme) => {
        document.documentElement.style.colorScheme = scheme;
      },
    });
  }, [dark]);

  return (
    <ThemeContext.Provider value={{ dark, setDark }}>
      {children}
    </ThemeContext.Provider>
  );
}

/**
 * The theme, or null outside a provider. For the sidebar's account menu, which renders in harnesses
 * that mount the shell alone: there the theme choices are drawn disabled rather than throwing.
 */
export function useOptionalTheme(): ThemeContextValue | null {
  return useContext(ThemeContext);
}

export function useTheme() {
  const value = useContext(ThemeContext);

  if (!value) {
    throw new Error("useTheme must be used within ThemeProvider");
  }

  return value;
}
