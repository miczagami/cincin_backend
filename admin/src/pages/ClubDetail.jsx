import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { api } from "../api.js";
import { ActionButton, AuditList, Badge, Card, Facts, Loading, Table, fmtDate, fmtDay, useFlash, useLoad } from "../ui.jsx";

export default function ClubDetail() {
  const { id } = useParams();
  const state = useLoad(() => api.get(`/admin/clubs/${id}`), [id]);
  const [flash, setFlash] = useFlash();
  const [newAdmin, setNewAdmin] = useState("");
  const done = (message) => () => { setFlash(message); state.reload(); };

  return (
    <Loading state={state}>
      {(d) => {
        const c = d.club;
        const path = `/admin/clubs/${c.id}`;
        const current = d.members.filter((m) => !m.leftAt && !m.deletedAt && m.id !== c.admin.id);
        return (
          <>
            <p className="crumbs"><Link to="/clubs">Cellar Clubs</Link> /</p>
            <h1>{c.name} {c.archivedAt && <Badge>Archived</Badge>}</h1>
            {flash}
            <div className="actions">
              {!c.archivedAt && current.length > 0 && (
                <>
                  <select value={newAdmin} onChange={(e) => setNewAdmin(e.target.value)} aria-label="New admin">
                    <option value="">Hand over to…</option>
                    {current.map((m) => <option key={m.id} value={m.id}>{m.displayName}</option>)}
                  </select>
                  <ActionButton label="Hand over" needsReason disabled={!newAdmin}
                    confirm={`${current.find((m) => m.id === newAdmin)?.displayName ?? "The member"} becomes the club's admin. ${c.admin.displayName} stays in it as a member.`}
                    run={(v) => api.post(`${path}/hand-over`, { userId: newAdmin, reason: v.reason })}
                    onDone={() => { setNewAdmin(""); done("Club handed over.")(); }} />
                </>
              )}
              {!c.archivedAt ? (
                <ActionButton label="Archive club" needsReason tone="danger"
                  confirm="The club becomes read-only and its active season ends. Members can't join, play into it or start seasons."
                  run={(v) => api.post(`${path}/archive`, v)} onDone={done("Club archived.")} />
              ) : (
                <ActionButton label="Unarchive club" needsReason
                  confirm="The club opens again. Its admin starts a new season in the app."
                  run={(v) => api.post(`${path}/unarchive`, v)} onDone={done("Club unarchived.")} />
              )}
            </div>
            <Card title="Club">
              <Facts rows={[
                ["Club ID", <code>{c.id}</code>],
                ["Invite code", <code>{c.inviteCode}</code>],
                ["Admin", <><Link to={`/users/${c.admin.id}`}>{c.admin.displayName}</Link> {c.admin.deletedAt && <Badge tone="danger">Deleted</Badge>}</>],
                ["Members", `${c.memberCount}${c.memberCap ? ` of ${c.memberCap}` : ""}`],
                ["Games", c.gameCount],
                ["Created", fmtDate(c.createdAt)],
                c.archivedAt && ["Archived", fmtDate(c.archivedAt)],
              ]} />
            </Card>
            <Card title="Members">
              <Table rows={d.members}
                columns={[
                  { label: "Name", render: (m) => <Link to={`/users/${m.id}`}>{m.displayName}</Link> },
                  { label: "Role", render: (m) => (m.role === "ADMIN" ? "Admin" : "Member") },
                  { label: "Tier", render: (m) => m.subscriptionTier },
                  { label: "Joined", render: (m) => fmtDay(m.joinedAt) },
                  { label: "Status", render: (m) => (m.deletedAt ? "Account deleted" : m.leftAt ? `Left ${fmtDay(m.leftAt)}` : "Member") },
                ]} />
            </Card>
            <div className="grid">
              <Card title="Seasons">
                <Table rows={d.seasons} empty="No seasons."
                  columns={[
                    { label: "Name", render: (s) => s.name || "Season" },
                    { label: "Status", render: (s) => s.status.toLowerCase() },
                    { label: "From", render: (s) => fmtDay(s.startDate) },
                    { label: "To", render: (s) => fmtDay(s.endDate) },
                  ]} />
              </Card>
              <Card title="Recent activity">
                <Table rows={d.activity} empty="No activity."
                  columns={[
                    { label: "When", render: (a) => fmtDate(a.createdAt) },
                    { label: "What", render: (a) => a.type.replaceAll("_", " ").toLowerCase() },
                  ]} />
              </Card>
            </div>
            <Card title="Staff changes to this club">
              <AuditList entries={d.staffActions} />
            </Card>
          </>
        );
      }}
    </Loading>
  );
}
