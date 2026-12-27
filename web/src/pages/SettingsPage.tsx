import { useEffect, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api";
import { usageQuery } from "../lib/queries";
import { ago, fmtSize, personName } from "../lib/format";
import type { Usage } from "../lib/types";
import { Button, EmptyState, PageHead, SkeletonList } from "../components/ui";
import { useDialogs } from "../components/Dialogs";
import { useFail, useToast } from "../components/Toast";

const GiB = 1024 ** 3;
const MAX_FILE_GB = 5; // uploads are a single S3 request, which S3 caps at 5 GB

/** bytes -> a short GB string for an input box ("200", "0.5"). */
const toGb = (bytes: number) => String(+(bytes / GiB).toFixed(3));

/** Admin settings: the storage limits. Changes apply to the next upload. */
export function SettingsPage() {
  const { data, error } = useQuery(usageQuery);
  if (!data) {
    return error
      ? <EmptyState icon="alert" title="Couldn't load settings" text={error.message} />
      : <><PageHead title="Settings" /><SkeletonList /></>;
  }
  return (
    <>
      <PageHead title="Settings" sub="Visible to administrators only" />
      <StorageCard usage={data} />
    </>
  );
}

function StorageCard({ usage }: { usage: Usage }) {
  const qc = useQueryClient();
  const dialogs = useDialogs();
  const toast = useToast();
  const fail = useFail();
  const [total, setTotal] = useState(toGb(usage.limitBytes));
  const [maxFile, setMaxFile] = useState(toGb(usage.maxFileBytes));
  const [saving, setSaving] = useState(false);

  // Follow the server's numbers after a save (or if another admin changes them).
  useEffect(() => { setTotal(toGb(usage.limitBytes)); setMaxFile(toGb(usage.maxFileBytes)); }, [usage.limitBytes, usage.maxFileBytes]);

  const totalNum = Number(total);
  const maxNum = Number(maxFile);
  const locked = usage.totalLocked ?? false;
  const totalOk = locked || total.trim() !== "" && Number.isFinite(totalNum) && totalNum > 0;
  const maxOk = maxFile.trim() !== "" && Number.isFinite(maxNum) && maxNum > 0 && maxNum <= MAX_FILE_GB;
  const dirty = (!locked && toGb(usage.limitBytes) !== String(+totalNum.toFixed(3))) || toGb(usage.maxFileBytes) !== String(+maxNum.toFixed(3));
  const pct = Math.min(100, (usage.usedBytes / usage.limitBytes) * 100);
  const level = pct >= 100 ? "full" : pct >= 90 ? "high" : "";

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!totalOk || !maxOk || !dirty) return;
    if (!locked && totalNum * GiB < usage.usedBytes && !await dialogs.confirm(
      `${fmtSize(usage.usedBytes)} is already stored, which is more than ${fmtSize(totalNum * GiB)}. Existing files stay exactly as they are, but nobody can upload anything until the cap is raised or you're back under it. Trashed files still count.`,
      { title: "Set the cap below current usage?", ok: "Set it anyway", danger: true })) return;
    setSaving(true);
    try {
      const next = await api<Usage>("PUT", "/settings/storage", { totalStorageGb: locked ? undefined : totalNum, maxFileSizeGb: maxNum });
      qc.setQueryData(usageQuery.queryKey, next);
      toast("Storage limits saved");
    } catch (err) { fail(err); } finally { setSaving(false); }
  }

  return (
    <form className="settings-card" onSubmit={save}>
      <div className="settings-head">
        <h2>Storage</h2>
        <p>Limits for everything uploaded to this site. They apply to the next upload straight away.</p>
      </div>

      <div className={`storage settings-usage ${level}`}>
        <div className="storage-top"><span>Used</span><span>{fmtSize(usage.usedBytes)} of {fmtSize(usage.limitBytes)}</span></div>
        <div className="storage-bar" role="progressbar" aria-label="Storage used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
          <span style={{ width: `${Math.max(pct, usage.usedBytes ? 1.5 : 0)}%` }} />
        </div>
      </div>

      <div className="settings-fields">
        <label className="field">
          <span>Total storage cap</span>
          <div className="unit-input">
            <input className="input" inputMode="decimal" value={total} disabled={locked} aria-invalid={!totalOk} onChange={(e) => setTotal(e.target.value)} />
            <em>GB</em>
          </div>
          <small className={totalOk ? "" : "bad"}>
            {!totalOk ? "Enter a number greater than 0."
              : locked ? "Set by the site owner. Everything stored counts, including old versions and trashed files."
              : "Everything stored counts, including old versions and trashed files."}
          </small>
        </label>
        <label className="field">
          <span>Largest single file</span>
          <div className="unit-input">
            <input className="input" inputMode="decimal" value={maxFile} aria-invalid={!maxOk} onChange={(e) => setMaxFile(e.target.value)} />
            <em>GB</em>
          </div>
          <small className={maxOk ? "" : "bad"}>
            {maxOk ? `Up to ${MAX_FILE_GB} GB: uploads are sent in one request, which is the most S3 accepts.` : `Enter a number above 0 and at most ${MAX_FILE_GB}.`}
          </small>
        </label>
      </div>

      <div className="settings-foot">
        <span className="muted">
          {usage.updatedAt
            ? `Last changed ${ago(usage.updatedAt)} by ${personName(usage.updatedByName, usage.updatedBy)}`
            : "Using the defaults from deployment. Nothing has been changed here yet."}
        </span>
        <Button label={saving ? "Saving…" : "Save changes"} kind="primary" type="submit" disabled={!totalOk || !maxOk || !dirty || saving} />
      </div>
      <p className="settings-note">
        Files are never permanently deleted, so lowering a limit doesn't remove anything. It only stops new uploads that wouldn't fit.
        Moving a file to the trash doesn't free space.
      </p>
    </form>
  );
}
