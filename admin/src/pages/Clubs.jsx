import { useNavigate, useSearchParams } from "react-router-dom";
import { api } from "../api.js";
import { Badge, Card, Loading, SearchBox, Table, fmtDay, useLoad } from "../ui.jsx";

export default function Clubs() {
  const [params, setParams] = useSearchParams();
  const q = params.get("q") || "";
  const navigate = useNavigate();
  const state = useLoad(() => api.get(`/admin/clubs?q=${encodeURIComponent(q)}`), [q]);
  return (
    <>
      <h1>Cellar Clubs</h1>
      <SearchBox placeholder="Club name, invite code or club ID" initial={q} onSearch={(value) => setParams(value ? { q: value } : {})} />
      <Card title={q ? `Results for “${q}”` : "Newest clubs"}>
        <Loading state={state}>
          {({ clubs }) => (
            <Table rows={clubs} empty="No club matches." onRow={(c) => navigate(`/clubs/${c.id}`)}
              columns={[
                { label: "Name", render: (c) => c.name },
                { label: "Invite code", render: (c) => <code>{c.inviteCode}</code> },
                { label: "Admin", render: (c) => <>{c.admin.displayName} {c.admin.deletedAt && <Badge tone="danger">Deleted</Badge>}</> },
                { label: "Members", render: (c) => c.memberCount },
                { label: "", render: (c) => c.archivedAt && <Badge>Archived</Badge> },
                { label: "Created", render: (c) => fmtDay(c.createdAt) },
              ]} />
          )}
        </Loading>
      </Card>
    </>
  );
}
