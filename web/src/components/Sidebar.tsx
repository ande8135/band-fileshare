import { useQuery } from "@tanstack/react-query";
import { logout } from "../lib/auth";
import { usageQuery } from "../lib/queries";
import { fmtSize } from "../lib/format";
import type { Route } from "../lib/route";
import type { Me } from "../lib/types";
import { Avatar } from "./ui";
import { Icon, type IconName } from "./Icon";
import { useMenu } from "./Menu";
import { appName } from "../lib/config";
import { Logo } from "./Logo";

/** Whole-account storage against the limit. Hidden until the number is known. */
function StorageMeter() {
  const { data } = useQuery({ ...usageQuery, refetchInterval: 5 * 60_000 });
  if (!data) return null;
  const pct = Math.min(100, (data.usedBytes / data.limitBytes) * 100);
  const level = pct >= 100 ? "full" : pct >= 90 ? "high" : "";
  return (
    <div className={`storage ${level}`} title={`Largest single file: ${fmtSize(data.maxFileBytes)}. Trashed files still count.`}>
      <div className="storage-top"><span>Storage</span><span>{fmtSize(data.usedBytes)} of {fmtSize(data.limitBytes)}</span></div>
      <div className="storage-bar" role="progressbar" aria-label="Storage used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
        <span style={{ width: `${Math.max(pct, data.usedBytes ? 1.5 : 0)}%` }} />
      </div>
      {level && <p className="storage-note">{level === "full" ? "Storage is full. New uploads are blocked." : "Storage is almost full."}</p>}
    </div>
  );
}

export function Sidebar({ me, route, onEditProfile }: { me: Me; route: Route; onEditProfile: () => void }) {
  const openMenu = useMenu();
  const link = (view: Route["view"], href: string, icon: IconName, label: string) => (
    <a href={href} className={route.view === view ? "active" : undefined}>
      <Icon name={icon} />
      <span>{label}</span>
    </a>
  );
  return (
    <nav id="side">
      <div className="brand"><Logo className="brand-logo" /><span>{appName}</span></div>
      <div className="nav">
        {link("files", "#/", "folder", "Files")}
        {link("trash", "#/trash", "trash", "Trash")}
        {me.isAdmin && link("members", "#/members", "users", "Members")}
        {me.isAdmin && link("settings", "#/settings", "settings", "Settings")}
      </div>
      <StorageMeter />
      <button className="me" aria-haspopup="menu" onClick={(e) => openMenu(e.currentTarget, [
        { label: "Edit profile", icon: "user", onClick: onEditProfile },
        { label: "Sign out", icon: "logout", onClick: logout },
      ])}>
        <Avatar name={me.displayName} email={me.email} size={28} />
        <span className="me-text">
          <strong>{me.displayName || me.email.split("@")[0]}</strong>
          <span>{me.email}</span>
        </span>
        <Icon name="chevronDown" className="caret" />
      </button>
    </nav>
  );
}
