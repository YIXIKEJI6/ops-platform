export const APPEARANCE_KEY = "boardui-lii:appearance";

export const PRESET_OPTIONS = [
  { value: "default", label: "默认" },
  { value: "anthropic", label: "Anthropic" },
  { value: "simple-large", label: "超大字体简易" },
  { value: "night", label: "暗夜" },
  { value: "rose", label: "玫瑰花园" },
  { value: "lake", label: "湖光" },
  { value: "sunset", label: "日落霞光" },
  { value: "forest", label: "森林低语" },
  { value: "ocean", label: "海风" },
  { value: "lavender", label: "薰衣草梦" },
] as const;

export const APPEARANCE_OPTIONS = {
  mode: ["light", "dark"],
  preset: PRESET_OPTIONS.map(({ value }) => value),
  font: ["auto", "sans", "serif"],
  radius: ["auto", "0", "0.3", "0.5", "0.75", "1.0"],
  density: ["compact", "default", "spacious", "large"],
  sidebar: ["inset", "floating", "standard"],
  layout: ["default", "compact", "full"],
  width: ["full", "centered"],
} as const;

export type Appearance = {
  [K in keyof typeof APPEARANCE_OPTIONS]: (typeof APPEARANCE_OPTIONS)[K][number];
};

export const DEFAULT_APPEARANCE: Readonly<Appearance> = {
  mode: "light",
  preset: "default",
  font: "auto",
  radius: "auto",
  density: "default",
  sidebar: "floating",
  layout: "default",
  width: "full",
};

export function normalizeAppearance(raw: unknown): Appearance {
  const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return Object.fromEntries(
    Object.entries(DEFAULT_APPEARANCE).map(([key, fallback]) => {
      const options: readonly unknown[] = APPEARANCE_OPTIONS[key as keyof Appearance];
      return [key, options.includes(source[key]) ? source[key] : fallback];
    }),
  ) as Appearance;
}

export function appearanceAttributes(preferences: Appearance) {
  return Object.fromEntries(
    Object.entries(preferences).map(([key, value]) => [`lii${key[0].toUpperCase()}${key.slice(1)}`, value]),
  );
}

function scriptJSON(value: unknown) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function getAppearanceBootstrap(storageKey = APPEARANCE_KEY): string {
  return `(()=>{const defaults=${scriptJSON(DEFAULT_APPEARANCE)},options=${scriptJSON(APPEARANCE_OPTIONS)};let raw;try{raw=JSON.parse(localStorage.getItem(${scriptJSON(storageKey)})||'null')}catch{}const source=raw&&typeof raw==='object'?raw:{};const root=document.documentElement;for(const key of Object.keys(defaults)){const value=options[key].includes(source[key])?source[key]:defaults[key];root.dataset['lii'+key[0].toUpperCase()+key.slice(1)]=value;if(key==='mode')root.classList.toggle('dark',value==='dark')}})();`;
}

export const APPEARANCE_BOOTSTRAP = getAppearanceBootstrap();
