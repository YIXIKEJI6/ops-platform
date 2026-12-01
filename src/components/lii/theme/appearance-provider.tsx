"use client";

import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { applyTheme, applyThemeWithTransition, THEME_CHANGE_EVENT } from "@/components/application/theme/theme-toggle";

import {
  APPEARANCE_KEY,
  type Appearance,
  appearanceAttributes,
  normalizeAppearance,
} from "@/components/lii/theme/appearance";

type AppearanceUpdateOptions = {
  animate?: boolean;
  element?: HTMLElement | null;
  origin?: { x: number; y: number } | null;
};

type AppearanceContextValue = {
  preferences: Appearance;
  update: (patch: Partial<Appearance>, options?: AppearanceUpdateOptions) => void;
  reset: () => void;
  storageError: boolean;
};

const AppearanceContext = createContext<AppearanceContextValue | null>(null);

function readPreferences(storageKey: string) {
  try {
    return {
      preferences: normalizeAppearance(JSON.parse(localStorage.getItem(storageKey) || "null")),
      storageError: false,
    };
  } catch {
    return { preferences: normalizeAppearance(null), storageError: true };
  }
}

function applyAppearance(preferences: Appearance) {
  Object.assign(document.documentElement.dataset, appearanceAttributes(preferences));
  applyTheme(preferences.mode);
}

export function AppearanceProvider({
  children,
  storageKey = APPEARANCE_KEY,
}: {
  children: ReactNode;
  storageKey?: string;
}) {
  const [preferences, setPreferences] = useState<Appearance>(() => normalizeAppearance(null));
  const [storageError, setStorageError] = useState(false);
  const current = useRef(preferences);
  const desiredMode = useRef<Appearance["mode"] | null>(null);
  const activeMode = useRef<Appearance["mode"] | null>(null);
  const pendingTheme = useRef<({ mode: Appearance["mode"] } & AppearanceUpdateOptions) | null>(null);
  const mounted = useRef(true);
  const applyingAppearance = useRef(false);

  useEffect(() => {
    mounted.current = true;
    const sync = () => {
      const next = readPreferences(storageKey);
      desiredMode.current = activeMode.current ? next.preferences.mode : null;
      pendingTheme.current = null;
      current.current = next.preferences;
      setPreferences(next.preferences);
      setStorageError(next.storageError);
      applyAppearance(next.preferences);
    };
    sync();
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea === window.localStorage && (event.key === storageKey || event.key === null)) sync();
    };
    window.addEventListener("storage", onStorage);
    return () => {
      mounted.current = false;
      pendingTheme.current = null;
      window.removeEventListener("storage", onStorage);
    };
  }, [storageKey]);

  const save = useCallback(
    (next: Appearance) => {
      current.current = next;
      setPreferences(next);
      applyingAppearance.current = true;
      try {
        applyAppearance(next);
      } finally {
        applyingAppearance.current = false;
      }
      try {
        localStorage.setItem(storageKey, JSON.stringify(next));
        setStorageError(false);
      } catch {
        setStorageError(true);
      }
    },
    [storageKey],
  );

  // Official theme controls and the Lii shell share the same visual transition.
  // Persist inside the transition callback's event, before the browser captures
  // the new palette; waiting until the animation ends would leave stale UI.
  useEffect(() => {
    const onThemeChange = (event: Event) => {
      if (applyingAppearance.current) return;
      const mode = (event as CustomEvent).detail;
      // A newer direct sync can arrive before an older View Transition's
      // callback. Keep that late callback from overwriting the latest intent.
      if (mode === activeMode.current && desiredMode.current && mode !== desiredMode.current) {
        save(normalizeAppearance({ ...current.current, mode: desiredMode.current }));
        return;
      }
      if ((mode === "light" || mode === "dark") && current.current.mode !== mode) {
        save(normalizeAppearance({ ...current.current, mode }));
      }
    };
    window.addEventListener(THEME_CHANGE_EVENT, onThemeChange);
    return () => window.removeEventListener(THEME_CHANGE_EVENT, onThemeChange);
  }, [save]);

  const runPendingTheme = useCallback(async () => {
    if (activeMode.current) return;
    while (pendingTheme.current && mounted.current) {
      const request = pendingTheme.current;
      pendingTheme.current = null;
      activeMode.current = request.mode;
      try {
        await applyThemeWithTransition(request.mode, request);
      } finally {
        activeMode.current = null;
      }
    }
    desiredMode.current = null;
  }, []);

  const update = useCallback(
    (patch: Partial<Appearance>, options: AppearanceUpdateOptions = {}) => {
      const next = normalizeAppearance({ ...current.current, ...patch });
      const visibleMode = document.documentElement.classList.contains("dark") ? "dark" : "light";
      if (patch.mode !== undefined) {
        desiredMode.current = next.mode;
        pendingTheme.current = null;
      }
      if (next.mode !== current.current.mode && next.mode !== visibleMode && options.animate !== false) {
        save({ ...next, mode: current.current.mode });
        pendingTheme.current = {
          mode: next.mode,
          origin: options.origin,
          element: options.element ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null),
        };
        void runPendingTheme();
      } else save(next);
    },
    [save, runPendingTheme],
  );
  const reset = useCallback(() => save({ ...normalizeAppearance(null), mode: current.current.mode }), [save]);
  const value = useMemo(
    () => ({ preferences, update, reset, storageError }),
    [preferences, update, reset, storageError],
  );

  return <AppearanceContext.Provider value={value}>{children}</AppearanceContext.Provider>;
}

export function useAppearance() {
  const value = useContext(AppearanceContext);
  if (!value) throw new Error("useAppearance 需要位于 AppearanceProvider 内");
  return value;
}
