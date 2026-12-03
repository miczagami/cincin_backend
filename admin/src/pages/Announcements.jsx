import { useEffect, useState } from "react";
import { api } from "../api.js";
import { Card, Loading, Table, fmtDate, useFlash, useLoad } from "../ui.jsx";

const AUDIENCES = { all: "Every player", free: "Free players", pro: "Pro players" };

export default function Announcements() {
  const state = useLoad(() => api.get("/admin/announcements"));
  const [form, setForm] = useState({ audience: "all", title: "", body: "" });
  const [count, setCount] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [flash, setFlash] = useFlash();

  useEffect(() => {
    setCount(null);
    api.get(`/admin/announcements/audience?audience=${form.audience}`).then((r) => setCount(r.count), () => {});
  }, [form.audience]);

  const send = async (e) => {
    e.preventDefault();
    if (!window.confirm(`Send “${form.title}” to ${count ?? "every"} player(s) (${AUDIENCES[form.audience].toLowerCase()})? It can't be taken back.`)) return;
    setBusy(true);
    setError(null);
    try {
      const sent = await api.post("/admin/announcements", form);
      setFlash(`Sent to ${sent.recipientCount} player(s).`);
      setForm({ ...form, title: "", body: "" });
      state.reload();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <h1>Announcements</h1>
      <p className="muted">
        An announcement goes into each player's notification list in the app. It is not sent by push or email:
        news sent that way needs the player's marketing consent, which goes through SendGrid's marketing tools instead.
      </p>
      {flash}
      <Card title="New announcement">
        <form onSubmit={send}>
          <label className="field">
            <span>Who gets it</span>
            <select value={form.audience} onChange={(e) => setForm({ ...form, audience: e.target.value })}>
              {Object.entries(AUDIENCES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            <span className="muted small">{count === null ? "Counting…" : `${count.toLocaleString()} player(s)`}</span>
          </label>
          <label className="field">
            <span>Title ({form.title.length}/80)</span>
            <input required maxLength={80} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
          </label>
          <label className="field">
            <span>Message ({form.body.length}/500)</span>
            <textarea required maxLength={500} rows={4} value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} />
          </label>
          {error && <p className="error">{error}</p>}
          <button className="btn btn-primary" type="submit" disabled={busy || !count}>{busy ? "Sending…" : "Send"}</button>
        </form>
      </Card>
      <Card title="Sent">
        <Loading state={state}>
          {({ announcements }) => (
            <Table rows={announcements} empty="None sent yet."
              columns={[
                { label: "When", render: (a) => fmtDate(a.createdAt) },
                { label: "Title", render: (a) => a.title },
                { label: "To", render: (a) => AUDIENCES[a.audience] },
                { label: "Players", render: (a) => a.recipientCount.toLocaleString() },
              ]} />
          )}
        </Loading>
      </Card>
    </>
  );
}
