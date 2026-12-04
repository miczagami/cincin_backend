import { useState } from "react";
import { isAdmin, useStaff } from "../App.jsx";
import { api } from "../api.js";
import { Badge, Card, Loading, useFlash, useLoad } from "../ui.jsx";

function SettingRow({ setting, editable, onSaved }) {
  const [value, setValue] = useState(setting.value);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const dirty = value !== setting.value;

  const save = async (next) => {
    const sent = setting.type === "int" ? Number(next) : next;
    if (setting.confirm && !window.confirm(`${setting.label}: change to ${JSON.stringify(sent)}?\n\n${setting.description}`)) return;
    setBusy(true);
    setError(null);
    try {
      await api.put(`/admin/settings/${setting.key}`, { value: sent });
      onSaved(`${setting.label} saved.`);
    } catch (err) {
      setError(err.message);
      setValue(setting.value);
    } finally {
      setBusy(false);
    }
  };
  const reset = async () => {
    if (!window.confirm(`Put ${setting.label} back to its default (${JSON.stringify(setting.default)})?`)) return;
    try {
      await api.del(`/admin/settings/${setting.key}`);
      onSaved(`${setting.label} back to its default.`);
    } catch (err) {
      setError(err.message);
    }
  };

  let input;
  if (setting.type === "bool") {
    input = (
      <label className="toggle">
        <input type="checkbox" checked={value} disabled={!editable || busy} onChange={(e) => { setValue(e.target.checked); save(e.target.checked); }} />
        <span>{value ? "On" : "Off"}</span>
      </label>
    );
  } else {
    input = (
      <form className="inline" onSubmit={(e) => { e.preventDefault(); save(value); }}>
        {setting.type === "int" ? (
          <input type="number" min={setting.min} max={setting.max} value={value} disabled={!editable} onChange={(e) => setValue(e.target.value === "" ? "" : Number(e.target.value))} />
        ) : (
          <input type="text" maxLength={setting.maxLength} value={value} disabled={!editable} onChange={(e) => setValue(e.target.value)} className="wide-input" />
        )}
        {editable && dirty && <button className="btn btn-primary" type="submit" disabled={busy}>Save</button>}
      </form>
    );
  }

  return (
    <div className="setting">
      <div className="setting-text">
        <div className="setting-label">
          {setting.label} {setting.changed && <Badge tone="info">Changed</Badge>} {setting.confirm && <Badge tone="warn">Careful</Badge>}
        </div>
        <div className="muted">{setting.description}</div>
        <div className="muted small">
          Default: {JSON.stringify(setting.default)}{setting.type === "int" ? ` · allowed ${setting.min}–${setting.max}` : ""}
          {editable && setting.changed && <> · <button className="btn btn-link" onClick={reset}>reset</button></>}
        </div>
        {error && <p className="error">{error}</p>}
      </div>
      <div className="setting-input">{input}</div>
    </div>
  );
}

export default function Settings() {
  const staff = useStaff();
  const editable = isAdmin(staff);
  const state = useLoad(() => api.get("/admin/settings"));
  const [flash, setFlash] = useFlash();

  return (
    <>
      <h1>Settings &amp; flags</h1>
      <p className="muted">
        Changes apply without a deploy, on every API server within 30 seconds. Every change is in the audit log.
        {!editable && " Only admin staff can change them."}
      </p>
      <p className="banner">
        The player app still shows its own copy of some limits (for example the guess timer choices and "1 Cellar Club" wording) until it reads them from the API.
        A limit changed here is always enforced by the API, but the app's wording may disagree until then.
      </p>
      {flash}
      <Loading state={state}>
        {({ settings }) => {
          const groups = [...new Set(settings.map((s) => s.group))];
          return groups.map((group) => (
            <Card key={group} title={group}>
              {settings.filter((s) => s.group === group).map((s) => (
                <SettingRow key={`${s.key}:${JSON.stringify(s.value)}`} setting={s} editable={editable} onSaved={(m) => { setFlash(m); state.reload(); }} />
              ))}
            </Card>
          ));
        }}
      </Loading>
    </>
  );
}
