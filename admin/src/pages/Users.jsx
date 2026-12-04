import { useNavigate, useSearchParams } from "react-router-dom";
import { api } from "../api.js";
import { Badge, Card, Loading, SearchBox, Table, fmtDay, useLoad } from "../ui.jsx";

export function AccountBadges({ user }) {
  return (
    <>
      {user.deletedAt && <Badge tone={user.purgedAt ? "neutral" : "danger"}>{user.purgedAt ? "Erased" : "Deleted"}</Badge>}
      {user.subscriptionTier === "PRO" && <Badge tone="gold">Pro</Badge>}
      {user.staffRole && <Badge tone="info">{user.staffRole === "ADMIN" ? "Admin staff" : "Support staff"}</Badge>}
      {!user.emailVerified && !user.deletedAt && <Badge tone="warn">Email unverified</Badge>}
    </>
  );
}

export default function Users() {
  const [params, setParams] = useSearchParams();
  const q = params.get("q") || "";
  const navigate = useNavigate();
  const state = useLoad(() => api.get(`/admin/users?q=${encodeURIComponent(q)}`), [q]);

  return (
    <>
      <h1>Players</h1>
      <SearchBox placeholder="Email, name, user ID or Stripe customer ID" initial={q} onSearch={(value) => setParams(value ? { q: value } : {})} />
      <Card title={q ? `Results for “${q}”` : "Newest players"}>
        <Loading state={state}>
          {({ users }) => (
            <Table
              rows={users}
              empty="No player matches."
              onRow={(u) => navigate(`/users/${u.id}`)}
              columns={[
                { label: "Name", render: (u) => u.displayName },
                { label: "Email", render: (u) => u.email },
                { label: "", render: (u) => <AccountBadges user={u} /> },
                { label: "Joined", render: (u) => fmtDay(u.createdAt) },
              ]}
            />
          )}
        </Loading>
      </Card>
    </>
  );
}
