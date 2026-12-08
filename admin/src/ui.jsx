import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";

export const fmtDate = (value) => (value ? new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "—");
export const fmtDay = (value) => (value ? new Date(value).toLocaleDateString(undefined, { dateStyle: "medium" }) : "—");

/** Load `fn()` on mount and whenever `deps` change: { data, error, loading, reload }. */
export function useLoad(fn, deps = []) {
  const [state, setState] = useState({ data: null, error: null, loading: true });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const load = useCallback(() => {
    setState((s) => ({ ...s, loading: true, error: null }));
    return fn().then(
      (data) => setState({ data, error: null, loading: false }),
      (error) => setState({ data: null, error, loading: false }),
    );
  }, deps);
  useEffect(() => { load(); }, [load]);
  return { ...state, reload: load };
}

export function Loading({ state, children }) {
  if (state.error) return <p className="error">{state.error.message}</p>;
  if (state.loading && !state.data) return <p className="muted">Loading…</p>;
  return children(state.data);
}

export const Card = ({ title, actions, children }) => (
  <section className="card">
    {(title || actions) && (
      <header className="card-head">
        {title && <h2>{title}</h2>}
        {actions && <div className="card-actions">{actions}</div>}
      </header>
    )}
    {children}
  </section>
);

export const Badge = ({ tone = "neutral", children }) => <span className={`badge badge-${tone}`}>{children}</span>;

/** A two-column list of label → value. */
export const Facts = ({ rows }) => (
  <dl className="facts">
    {rows.filter(Boolean).map(([label, value]) => (
      <div key={label}>
        <dt>{label}</dt>
        <dd>{value ?? "—"}</dd>
      </div>
    ))}
  </dl>
);

export function Table({ columns, rows, empty = "Nothing here.", onRow }) {
  if (!rows?.length) return <p className="muted">{empty}</p>;
  return (
    <div className="table-wrap stack-on-phone">
      <table>
        <thead>
          <tr>{columns.map((c) => <th key={c.label}>{c.label}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={row.id ?? i} className={onRow ? "clickable" : undefined} onClick={onRow ? () => onRow(row) : undefined}>
              {columns.map((c) => <td key={c.label} data-label={c.label}><div className="cell">{c.render(row)}</div></td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * A button for a support action. It opens a small form: a reason when `needsReason` (who asked, or
 * the ticket: it goes in the audit log), and any `fields`. `confirm` is the sentence that says what
 * will happen. Calls `run(values)`, then `onDone(result)`.
 */
export function ActionButton({ label, confirm, needsReason = false, fields = [], run, onDone, tone = "default", disabled }) {
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const close = () => { setOpen(false); setValues({}); setError(null); };
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await run(values);
      close();
      onDone?.(result);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button type="button" className={`btn btn-${tone}`} onClick={() => setOpen(true)} disabled={disabled}>{label}</button>
      {open && (
        <div className="modal-backdrop" onClick={close}>
          <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
            <h3>{label}</h3>
            {confirm && <p>{confirm}</p>}
            {fields.map((f) => (
              <label key={f.name} className="field">
                <span>{f.label}</span>
                {f.options ? (
                  <select required value={values[f.name] ?? ""} onChange={(e) => setValues({ ...values, [f.name]: e.target.value })}>
                    <option value="" disabled>Choose…</option>
                    {f.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                ) : (
                  <input
                    type={f.type || "text"}
                    min={f.min}
                    max={f.max}
                    required
                    value={values[f.name] ?? ""}
                    onChange={(e) => setValues({ ...values, [f.name]: e.target.value })}
                  />
                )}
              </label>
            ))}
            {needsReason && (
              <label className="field">
                <span>Reason (who asked, or the ticket). It goes in the audit log.</span>
                <textarea required minLength={3} maxLength={500} rows={2} value={values.reason ?? ""} onChange={(e) => setValues({ ...values, reason: e.target.value })} />
              </label>
            )}
            {error && <p className="error">{error}</p>}
            <div className="modal-actions">
              <button type="button" className="btn" onClick={close}>Cancel</button>
              <button type="submit" className={`btn btn-${tone === "default" ? "primary" : tone}`} disabled={busy}>{busy ? "Working…" : label}</button>
            </div>
          </form>
        </div>
      )}
    </>
  );
}

/** A flash message after an action. */
export function useFlash() {
  const [flash, setFlash] = useState(null);
  useEffect(() => {
    if (!flash) return undefined;
    const timer = setTimeout(() => setFlash(null), 5000);
    return () => clearTimeout(timer);
  }, [flash]);
  return [flash ? <p className="flash" role="status">{flash}</p> : null, setFlash];
}

export function SearchBox({ placeholder, initial = "", onSearch }) {
  const [q, setQ] = useState(initial);
  return (
    <form className="search" onSubmit={(e) => { e.preventDefault(); onSearch(q.trim()); }}>
      <input type="search" placeholder={placeholder} value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
      <button className="btn btn-primary" type="submit">Search</button>
    </form>
  );
}

/** A short form of an action the audit log records. */
export const ACTION_LABELS = {
  "user.restore": "Restored the deleted account",
  "user.sign_out_everywhere": "Signed out everywhere",
  "user.resend_verification": "Resent the verification email",
  "user.mark_email_verified": "Marked the email verified",
  "user.mark_age_verified": "Marked the age verified",
  "user.require_age_proof": "Required proof of age",
  "user.reset_scans": "Reset this month's scans",
  "user.grant_scans": "Granted extra scans",
  "user.delete": "Deleted the account",
  "user.comp_pro": "Comped Pro",
  "user.end_comp_pro": "Ended comped Pro",
  "club.hand_over": "Handed the club over",
  "club.archive": "Archived the club",
  "club.unarchive": "Unarchived the club",
  "setting.update": "Changed a setting",
  "setting.reset": "Reset a setting to its default",
  "announcement.send": "Sent an announcement",
  "job.update": "Changed a scheduled job",
  "job.reset": "Reset a scheduled job to its default",
  "job.run": "Ran a scheduled job now",
  "staff.set_role": "Changed a staff role",
  "retailer_link.add": "Added a retailer link",
  "retailer_link.update": "Changed a retailer link",
  "retailer_link.remove": "Removed a retailer link",
};

const DETAIL_LABELS = {
  reason: "Reason", days: "Days", until: "Until", previous: "Was", value: "Now", fromUserId: "From",
  toUserId: "To", scansUsedBefore: "Scans used before", audience: "Audience", title: "Title",
  recipientCount: "Players", role: "Role", before: "Was", after: "Now", amount: "Extra scans",
  self: "Own account", bottleId: "Bottle", partner: "Retailer", url: "Link", price: "Price",
  currency: "Currency", bidCents: "Bid (cents)", changed: "Changed",
};

// A scheduled job's state in an audit entry ({ enabled, schedule }), as staff would say it
const jobState = ({ enabled, schedule }) => `${enabled ? "On" : "Off"} · ${schedule ? schedule : "default schedule"}`;

/** An audit entry's details, readably: a player's ID links to their page. */
function Details({ details }) {
  if (!details) return "—";
  return (
    <dl className="details">
      {Object.entries(details).map(([key, value]) => (
        <div key={key}>
          <dt>{DETAIL_LABELS[key] || key}</dt>
          <dd>
            {/UserId$/.test(key) && value ? <Link to={`/users/${value}`}>{value}</Link>
              : key === "until" ? fmtDate(value)
              : value === null ? "none" : typeof value === "string" ? value
              : value === true ? "Yes"
              : value && typeof value === "object" && "enabled" in value ? jobState(value)
              : JSON.stringify(value)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function AuditList({ entries }) {
  return (
    <Table
      rows={entries}
      empty="No staff changes yet."
      columns={[
        { label: "When", render: (e) => fmtDate(e.createdAt) },
        { label: "Who", render: (e) => e.actorEmail },
        { label: "What", render: (e) => <>{ACTION_LABELS[e.action] || e.action}{(e.targetType === "setting" || e.targetType === "job") && <> <code>{e.targetId}</code></>}</> },
        { label: "Details", render: (e) => <Details details={e.details} /> },
      ]}
    />
  );
}
