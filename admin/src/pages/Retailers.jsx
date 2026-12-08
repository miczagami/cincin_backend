import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../api.js";
import { Badge, Card, Loading, SearchBox, Table, useFlash, useLoad } from "../ui.jsx";

/**
 * Retailers (cincin_backend#97): each bottle's retailer links and their bids. The highest bid is the
 * bottle's featured seller, behind the Buy button in the app's Cellar. Support staff look; admin
 * staff add, change and remove links. Every change goes in the audit log.
 */

const money = (value, currency = "AUD") =>
  value == null ? "—" : new Intl.NumberFormat(undefined, { style: "currency", currency }).format(value);

const toCents = (dollars) => Math.round(Number(dollars) * 100);

function LinkForm({ title, link, onSave, onClose }) {
  const [values, setValues] = useState({
    partner: link?.partner ?? "",
    url: link?.url ?? "",
    price: link?.price ?? "",
    currency: link?.currency ?? "AUD",
    bid: link ? (link.bidCents / 100).toFixed(2) : "0.00",
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const set = (name) => (e) => setValues({ ...values, [name]: e.target.value });

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onSave({
        partner: values.partner.trim(),
        url: values.url.trim(),
        price: values.price === "" ? null : Number(values.price),
        currency: values.currency.trim().toUpperCase(),
        bidCents: toCents(values.bid),
      });
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <h3>{title}</h3>
        <label className="field"><span>Retailer</span>
          <input required maxLength={100} value={values.partner} onChange={set("partner")} />
        </label>
        <label className="field"><span>Link to the bottle (https://)</span>
          <input required type="url" pattern="https://.*" value={values.url} onChange={set("url")} />
        </label>
        <label className="field"><span>Price (optional)</span>
          <input type="number" min="0" step="0.01" value={values.price} onChange={set("price")} />
        </label>
        <label className="field"><span>Currency</span>
          <input required minLength={3} maxLength={3} value={values.currency} onChange={set("currency")} />
        </label>
        <label className="field"><span>Bid per click, in dollars. The highest bid is the featured seller.</span>
          <input required type="number" min="0" max="1000" step="0.01" value={values.bid} onChange={set("bid")} />
        </label>
        {error && <p className="error">{error}</p>}
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? "Working…" : "Save"}</button>
        </div>
      </form>
    </div>
  );
}

function BottleLinks({ bottle, canEdit, onChanged, setFlash }) {
  const [editing, setEditing] = useState(null); // "new", or the link being changed

  const remove = async (link) => {
    if (!window.confirm(`Remove ${link.partner}'s link? Its clicks are kept.`)) return;
    try {
      await api.del(`/admin/links/${link.id}`);
      setFlash(`Removed ${link.partner}'s link.`);
      onChanged();
    } catch (err) {
      setFlash(err.message);
    }
  };

  const columns = [
    { label: "Retailer", render: (l) => <>{l.partner} {l.featured && <Badge tone="gold">Featured</Badge>}</> },
    { label: "Price", render: (l) => money(l.price, l.currency || "AUD") },
    { label: "Bid / click", render: (l) => money(l.bidCents / 100, l.currency || "AUD") },
    { label: "Clicks", render: (l) => l.clicks },
    { label: "Link", render: (l) => <a href={l.url} target="_blank" rel="noopener noreferrer">Open</a> },
  ];
  if (canEdit) {
    columns.push({
      label: "",
      render: (l) => (
        <>
          <button type="button" className="btn" onClick={() => setEditing(l)}>Edit</button>{" "}
          <button type="button" className="btn btn-danger" onClick={() => remove(l)}>Remove</button>
        </>
      ),
    });
  }

  const title = [bottle.name, bottle.vintage].filter(Boolean).join(" · ");
  return (
    <Card title={title} actions={canEdit && <button type="button" className="btn btn-primary" onClick={() => setEditing("new")}>Add link</button>}>
      <p className="muted">{[bottle.producer, bottle.category, bottle.subcategory].filter(Boolean).join(" · ")}</p>
      <Table rows={bottle.links} empty="No retailer links: the app shows Find a Stockist." columns={columns} />
      {editing && (
        <LinkForm
          title={editing === "new" ? `Add a link for ${bottle.name}` : `Change ${editing.partner}'s link`}
          link={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSave={async (fields) => {
            if (editing === "new") await api.post(`/admin/bottles/${bottle.id}/links`, fields);
            else await api.patch(`/admin/links/${editing.id}`, fields);
            setFlash(editing === "new" ? `Added ${fields.partner}'s link.` : `Saved ${fields.partner}'s link.`);
            onChanged();
          }}
        />
      )}
    </Card>
  );
}

export default function Retailers({ canEdit }) {
  const [params, setParams] = useSearchParams();
  const q = params.get("q") || "";
  const state = useLoad(() => api.get(`/admin/bottles?q=${encodeURIComponent(q)}`), [q]);
  const [flash, setFlash] = useFlash();
  return (
    <>
      <h1>Retailers</h1>
      <p className="muted">
        Each bottle&apos;s retailer links and bids. The highest bid per click is the featured seller, behind the
        Buy button in the app&apos;s Cellar; a tie goes to the lower price.
      </p>
      {flash}
      <SearchBox placeholder="Bottle name, producer or bottle ID" initial={q} onSearch={(value) => setParams(value ? { q: value } : {})} />
      <Loading state={state}>
        {({ bottles }) => (
          bottles.length === 0
            ? <Card><p className="muted">{q ? "No bottle matches." : "No bottle has a retailer link yet. Search for one to add a link."}</p></Card>
            : bottles.map((bottle) => (
              <BottleLinks key={bottle.id} bottle={bottle} canEdit={canEdit} onChanged={state.reload} setFlash={setFlash} />
            ))
        )}
      </Loading>
    </>
  );
}
