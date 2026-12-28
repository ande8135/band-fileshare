import { useState } from "react";
import { appName } from "../lib/config";

/** The band's logo, with its light-theme variant. Wordmarks (wider than tall) get the "wide" class. */
export function Logo({ className, alt = "" }: { className: string; alt?: string }) {
  const [wide, setWide] = useState(false);
  return (
    <picture>
      <source srcSet="/logo-light.png" media="(prefers-color-scheme: light)" />
      <img
        className={wide ? `${className} wide` : className}
        src="/logo.png"
        // A wordmark replaces the app name in the sidebar, so it has to carry the name itself.
        alt={wide ? alt || appName : alt}
        onLoad={(e) => setWide(e.currentTarget.naturalWidth > e.currentTarget.naturalHeight * 1.2)}
      />
    </picture>
  );
}
