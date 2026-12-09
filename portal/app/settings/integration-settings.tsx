"use client";

import { useState, useEffect, type ReactNode } from "react";
import type { IntegrationSpec, IntegrationView } from "@/lib/integration-settings";

const INPUT =
  "w-full bg-surface-muted border border-line-strong rounded-lg px-3 py-2 text-sm text-ink placeholder:text-ink-faint focus:outline-none focus:border-primary focus:bg-surface transition-colors";
const LABEL = "block text-xs font-medium text-ink-soft mb-1";
const SAVED_SECRET = "Saved. Leave blank to keep it.";

/**
 * The form for one integration in lib/integrations: its fields come from the
 * spec. Secrets are write-only — the inputs start empty, and a blank one keeps
 * the stored value.
 */
export function IntegrationSettings({
  name,
  spec,
  description,
  help,
  configuredNote = "Configured. Takes effect at once, no restart needed.",
  bare = false,
}: {
  /** The route segment: /api/settings/integrations/<name>. */
  name: string;
  spec: IntegrationSpec;
  description: ReactNode;
  help?: ReactNode;
  configuredNote?: string;
  /** Render just the card, for a section that already has a heading. */
  bare?: boolean;
}) {
  const url = `/api/settings/integrations/${name}`;
  const fields = Object.entries(spec.fields);
  const [view, setView] = useState<IntegrationView | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [form, setForm] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function apply(v: IntegrationView) {
    setView(v);
    setForm(Object.fromEntries(fields.map(([f, s]) => [f, s.secret ? "" : (v.values[f] ?? "")])));
  }

  useEffect(() => {
    fetch(url)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((data: IntegrationView) => apply(data))
      .catch(() => setError(`Couldn't load the ${spec.title} settings.`))
      .finally(() => setLoaded(true));
  }, [url]);

  async function handleSave() {
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data) {
        setError(data?.error ?? `Couldn't save the ${spec.title} settings.`);
        return;
      }
      apply(data as IntegrationView);
      setSaved(true);
    } catch {
      setError("Couldn't reach the portal. Try again.");
    } finally {
      setSaving(false);
    }
  }

  async function handleRemove() {
    if (!window.confirm(`Remove the ${spec.title} settings?\n\n${spec.title} stops working until they're entered again.`)) {
      return;
    }
    setError(null);
    setSaved(false);
    const res = await fetch(url, { method: "DELETE" }).catch(() => null);
    if (!res?.ok) {
      setError(`Couldn't remove the ${spec.title} settings.`);
      return;
    }
    apply({
      values: Object.fromEntries(fields.filter(([, s]) => !s.secret).map(([f]) => [f, ""])),
      secretsSet: Object.fromEntries(fields.filter(([, s]) => s.secret).map(([f]) => [f, false])),
      configured: false,
    });
  }

  const hasStored =
    !!view && (Object.values(view.secretsSet).some(Boolean) || Object.values(view.values).some(Boolean));

  const card = (
    <div className="border border-line bg-surface rounded-xl p-4 shadow-sm space-y-4">
      {!loaded ? (
        <p className="text-sm text-ink-faint">Loading...</p>
      ) : (
        <>
          <div>
            <p className="text-sm text-ink-soft mb-1">{description}</p>
            {view?.configured ? (
              <p className="text-sm text-good">{configuredNote}</p>
            ) : (
              <p className="text-sm text-ink-faint">Not configured</p>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {fields.map(([f, s]) => {
              const id = `${name}-${f}`;
              return (
                <div key={f}>
                  <label htmlFor={id} className={LABEL}>
                    {s.label}
                    {s.optional && <span className="text-ink-faint font-normal"> (optional)</span>}
                  </label>
                  <input
                    id={id}
                    type={s.secret ? "password" : "text"}
                    value={form[f] ?? ""}
                    onChange={(e) => {
                      setForm((prev) => ({ ...prev, [f]: e.target.value }));
                      setSaved(false);
                    }}
                    placeholder={s.secret && view?.secretsSet[f] ? SAVED_SECRET : (s.placeholder ?? "")}
                    autoComplete={s.secret ? "new-password" : "off"}
                    spellCheck={false}
                    className={s.secret ? INPUT : `${INPUT} font-mono`}
                  />
                </div>
              );
            })}
          </div>

          {help && <p className="text-xs text-ink-faint">{help}</p>}

          {error && (
            <p role="alert" className="text-sm text-bad">
              {error}
            </p>
          )}

          <div className="flex items-center gap-3">
            <button
              onClick={handleSave}
              disabled={saving}
              className="px-4 py-2 bg-primary text-white rounded-lg text-sm font-medium hover:bg-primary-hover disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              {saving ? "Saving..." : "Save"}
            </button>
            {hasStored && (
              <button
                onClick={handleRemove}
                disabled={saving}
                className="px-4 py-2 text-bad border border-bad/40 rounded-lg text-sm hover:bg-bad-soft disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                Remove
              </button>
            )}
            {saved && (
              <p role="status" className="text-sm text-good">
                Saved
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );

  if (bare) return card;
  return (
    <section className="space-y-4">
      <h2 className="text-lg font-semibold">{spec.title}</h2>
      {card}
    </section>
  );
}
