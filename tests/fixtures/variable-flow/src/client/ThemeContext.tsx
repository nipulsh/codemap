import { createContext, useContext, type ReactNode } from 'react';

export const ThemeContext = createContext({ dark: false });

export function ThemeProvider({ children }: { children: ReactNode }) {
  return <ThemeContext.Provider value={{ dark: true }}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  return useContext(ThemeContext);
}
