/** Runtime settings from /config.js, which Terraform writes next to the site. */
export interface AppConfig {
  appName?: string;
  accentColor?: string;
  apiUrl: string;
  cognitoDomain: string;
  clientId: string;
  redirectUri: string;
}

declare global {
  interface Window {
    APP_CONFIG: AppConfig;
  }
}

export const cfg: AppConfig = window.APP_CONFIG;

/** Set per deployment; the fallback covers hand-written local-dev configs. */
export const appName = cfg.appName ?? "VDI File Share";

/** Dark or white, whichever reads better on a #rrggbb background (WCAG relative luminance). */
function textOn(hex: string): string {
  const channel = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  // 0.179 is where contrast against black and against white is equal.
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5) > 0.179 ? "#111111" : "#ffffff";
}

// Applied at import time, before the first render, so the default color never flashes.
// The default orange is already in styles.css, with its hand-picked text color.
if (cfg.accentColor && cfg.accentColor.toLowerCase() !== "#ff6000") {
  const root = document.documentElement.style;
  root.setProperty("--accent", cfg.accentColor);
  root.setProperty("--on-accent", textOn(cfg.accentColor));
}
