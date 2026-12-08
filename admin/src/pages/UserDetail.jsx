import { Link, useParams } from "react-router-dom";
import { isAdmin, useStaff } from "../App.jsx";
import { api } from "../api.js";
import { ActionButton, AuditList, Badge, Card, Facts, Loading, Table, fmtDate, fmtDay, useFlash, useLoad } from "../ui.jsx";
import { AccountBadges } from "./Users.jsx";

// The regions the API knows a drinking age for (ageVerifyService DRINKING_AGE)
const AGE_REGIONS = [
  { value: "AU", label: "Australia (18+)" },
  { value: "NZ", label: "New Zealand (18+)" },
  { value: "GB", label: "United Kingdom (18+)" },
  { value: "US", label: "United States (21+)" },
];

// How the age was confirmed (ADR 0001), and why a player must prove it
const AGE_METHODS = { SELF_DECLARED: "Self-declared", DOCUMENT_CHECK: "ID check passed", STAFF: "Staff saw proof" };
const AGE_PROOF_REASONS = { DECLARED_UNDER_AGE: "declared a date of birth under age", REPORTED: "staff asked for proof" };

function ageCheck(u) {
  if (u.ageVerified) {
    return `${AGE_METHODS[u.ageVerifyMethod] || "Passed"} ${fmtDate(u.ageVerifiedAt)}${u.ageVerifyRegion ? ` (${u.ageVerifyRegion})` : ""}`;
  }
  if (u.ageProofRequired) {
    return <><Badge tone="danger">Proof required</Badge> {AGE_PROOF_REASONS[u.ageProofRequired]}{u.ageCheckPending ? "; ID check pending" : ""}</>;
  }
  return u.ageCheckPending ? <Badge tone="warn">Pending</Badge> : <Badge tone="warn">Not done</Badge>;
}

export default function UserDetail() {
  const { id } = useParams();
  const staff = useStaff();
  const state = useLoad(() => api.get(`/admin/users/${id}`), [id]);
  const [flash, setFlash] = useFlash();
  const done = (message) => () => { setFlash(message); state.reload(); };

  return (
    <Loading state={state}>
      {(d) => {
        const u = d.user;
        const self = u.id === staff.id;
        const open = !u.deletedAt;
        const path = `/admin/users/${u.id}`;
        return (
          <>
            <p className="crumbs"><Link to="/users">Players</Link> /</p>
            <h1>{u.displayName} <AccountBadges user={u} /></h1>
            {flash}
            {self && <p className="banner">This is your own account: support changes to it are refused, except granting extra scans.</p>}
            {u.deletedAt && !u.purgedAt && (
              <p className="banner banner-danger">
                Deleted {fmtDate(u.deletedAt)}. Restorable until {fmtDate(u.graceEndsAt)}; after that the daily purge erases it.
                Restore only on a request sent from the account's own email.
              </p>
            )}

            <div className="actions">
              {u.deletedAt && !u.purgedAt && (
                <ActionButton label="Restore account" tone="primary" disabled={self}
                  confirm="The player can sign in again. Their subscription, clubs and sessions stay ended."
                  run={() => api.post(`${path}/restore`)} onDone={done("Account restored.")} />
              )}
              {open && (
                <ActionButton label="Sign out everywhere" disabled={self}
                  confirm="Every session on every device ends now. The player signs in again."
                  run={() => api.post(`${path}/sign-out`)} onDone={(r) => done(`Signed out of ${r.sessionsEnded} session(s).`)()} />
              )}
              {open && !u.emailVerified && (
                <>
                  <ActionButton label="Resend verification" disabled={self}
                    confirm={`A new verification link goes to ${u.email}.`}
                    run={() => api.post(`${path}/resend-verification`)} onDone={done("Verification email sent.")} />
                  <ActionButton label="Mark email verified" needsReason tone="warn" disabled={self}
                    confirm="Only once the player has replied from this address, so you know it's theirs."
                    run={(v) => api.post(`${path}/verify-email`, v)} onDone={done("Email marked verified.")} />
                </>
              )}
              {isAdmin(staff) && open && !u.ageVerified && (
                <ActionButton label="Mark age verified" needsReason tone="warn" disabled={self}
                  confirm="Only once you've seen proof of their age, such as an ID, not a date they tell you. Enter the date of birth on it: one under the region's drinking age is refused."
                  fields={[
                    { name: "dateOfBirth", label: "Date of birth", type: "date", max: new Date().toISOString().slice(0, 10) },
                    { name: "region", label: "Region", options: AGE_REGIONS },
                  ]}
                  run={(v) => api.post(`${path}/age-verify`, v)} onDone={done("Age marked verified.")} />
              )}
              {open && !u.ageProofRequired && (
                <ActionButton label="Require proof of age" needsReason tone="danger" disabled={self}
                  confirm="For a player reported as under age. They stop playing now, and can't enter their date of birth again: they play once an admin has seen proof of their age and marked it verified."
                  run={(v) => api.post(`${path}/require-age-proof`, v)} onDone={done("The player must now prove their age.")} />
              )}
              {open && u.subscriptionTier === "FREE" && (
                <ActionButton label="Reset this month's scans" disabled={self}
                  confirm={`They have used ${u.monthlyScansUsed} scan(s) this month. They get the full allowance back.`}
                  run={() => api.post(`${path}/reset-scans`)} onDone={done("Scans reset.")} />
              )}
              {isAdmin(staff) && open && (
                <ActionButton label="Grant extra scans" needsReason
                  confirm={`Extra scans are used once a month's free scans run out, and carry over to later months until used. ${self ? "This is your own account: the grant is in the audit log." : `They have ${u.bonusScans}.`}`}
                  fields={[{ name: "amount", label: "Extra scans", type: "number", min: 1, max: 1000 }]}
                  run={(v) => api.post(`${path}/grant-scans`, { amount: Number(v.amount), reason: v.reason })}
                  onDone={(r) => done(`Extra scans granted. They now have ${r.bonusScans}.`)()} />
              )}
              {isAdmin(staff) && open && !u.paidSubscriptionActive && (
                <ActionButton label={u.compActive ? "Add comped Pro days" : "Comp Pro"} needsReason disabled={self}
                  confirm={u.compActive ? `Adds days after the comp's current end (${fmtDay(u.compProUntil)}).` : "The player gets Pro without paying, until it runs out. Then they go back to Free."}
                  fields={[{ name: "days", label: "Days", type: "number", min: 1, max: 366 }]}
                  run={(v) => api.post(`${path}/comp-pro`, { days: Number(v.days), reason: v.reason })} onDone={done("Pro comped.")} />
              )}
              {isAdmin(staff) && u.compActive && (
                <ActionButton label="End comped Pro" needsReason tone="danger" disabled={self}
                  confirm="Ends it now. Without a paid subscription the player goes back to Free, and leaves clubs past the Free limit."
                  run={(v) => api.post(`${path}/end-comp-pro`, v)} onDone={done("Comped Pro ended.")} />
              )}
              {isAdmin(staff) && open && (
                <ActionButton label="Delete account" needsReason tone="danger" disabled={self || Boolean(u.staffRole)}
                  confirm={`As if they deleted it in the app: any paid subscription is cancelled and comped Pro ends, they leave their clubs (one they run is handed on or archived), and they're signed out everywhere. You can restore it for ${d.graceDays ?? 30} days; after that the daily purge erases their personal data for good.${u.staffRole ? " This is a staff account: take its staff role away first." : ""}`}
                  fields={[{ name: "confirmEmail", label: `Type ${u.email} to confirm`, type: "text" }]}
                  run={(v) => api.post(`${path}/delete`, v)}
                  onDone={done("Account deleted. Restore it here within the grace period if needed.")} />
              )}
            </div>

            <div className="grid">
              <Card title="Account">
                <Facts rows={[
                  ["User ID", <code>{u.id}</code>],
                  ["Email", u.email],
                  ["Sign-in", u.authProvider === "EMAIL" ? "Email and password" : u.authProvider],
                  ["Email verified", u.emailVerified ? (u.emailVerifiedAt ? fmtDate(u.emailVerifiedAt) : "Yes") : <Badge tone="warn">No</Badge>],
                  ["Age check", ageCheck(u)],
                  ["Joined", fmtDate(u.createdAt)],
                  ["Location", u.location],
                  ["Terms / Privacy accepted", `${u.termsVersion || "—"} / ${u.privacyVersion || "—"}`],
                ]} />
              </Card>
              <Card title="Subscription">
                <Facts rows={[
                  ["Tier", u.subscriptionTier],
                  ["Stripe status", u.subscriptionStatus || "none"],
                  ["Plan", u.subscriptionPlan],
                  ["Period ends", fmtDay(u.subscriptionCurrentPeriodEnd)],
                  ["Trial", u.trialUsed ? `Used (ended ${fmtDay(u.trialEndsAt)})` : "Not used"],
                  ["Comped Pro", u.compActive ? `Until ${fmtDate(u.compProUntil)}` : "—"],
                  ["Stripe customer", u.stripeDashboardUrl ? <a href={u.stripeDashboardUrl} target="_blank" rel="noreferrer">{u.stripeCustomerId}</a> : "—"],
                  ["Scans this month", u.subscriptionTier === "FREE" ? u.monthlyScansUsed : "Unlimited (Pro)"],
                  ["Extra scans", u.bonusScans],
                ]} />
              </Card>
              <Card title="Notifications">
                <Facts rows={[
                  ["Email / push", `${u.notifEmail ? "on" : "off"} / ${u.notifPush ? "on" : "off"}`],
                  ["Marketing email / push", `${u.notifMarketingEmail ? "opted in" : "no"} / ${u.notifMarketingPush ? "opted in" : "no"}`],
                  ["Push devices", d.devices.length ? d.devices.map((x) => x.platform).join(", ") : "None"],
                  ["Signed-in sessions", d.sessions.length],
                ]} />
              </Card>
            </div>

            <Card title="Cellar Clubs">
              <Table rows={d.clubs} empty="Not in any club."
                columns={[
                  { label: "Club", render: (c) => <Link to={`/clubs/${c.id}`}>{c.name}</Link> },
                  { label: "Role", render: (c) => (c.isAdmin ? "Admin" : "Member") },
                  { label: "Joined", render: (c) => fmtDay(c.joinedAt) },
                  { label: "Status", render: (c) => (c.leftAt ? `Left ${fmtDay(c.leftAt)}` : c.archivedAt ? "Club archived" : "Member") },
                ]} />
            </Card>
            <Card title="Recent games">
              <Table rows={d.recentGames} empty="No games yet."
                columns={[
                  { label: "Started", render: (g) => fmtDate(g.createdAt) },
                  { label: "Bottle", render: (g) => g.bottle },
                  { label: "Code", render: (g) => <code>{g.gameCode}</code> },
                  { label: "Type", render: (g) => g.multiplayerType.replaceAll("_", " ").toLowerCase() },
                  { label: "Status", render: (g) => g.status.toLowerCase() },
                  { label: "Score", render: (g) => `${g.totalScore}${g.isHost ? " (host)" : ""}` },
                ]} />
            </Card>
            <Card title="Recent scans">
              <Table rows={d.recentScans} empty="No scans yet."
                columns={[
                  { label: "When", render: (s) => fmtDate(s.createdAt) },
                  { label: "How", render: (s) => s.inputMethod.replaceAll("_", " ").toLowerCase() },
                  { label: "Found", render: (s) => (s.bottle ? [s.bottle.name, s.bottle.vintage].filter(Boolean).join(" ") : <span className="muted">Nothing</span>) },
                  { label: "Confidence", render: (s) => (s.confidence == null ? "" : `${Math.round(s.confidence * 100)}%`) },
                  { label: "Photo", render: (s) => <ScanPhoto scan={s} /> },
                ]} />
            </Card>
            <div className="grid">
              <Card title="Recent notifications">
                <Table rows={d.recentNotifications} empty="None."
                  columns={[
                    { label: "When", render: (n) => fmtDate(n.createdAt) },
                    { label: "What", render: (n) => n.title },
                    { label: "Sent", render: (n) => [n.pushSent && "push", n.emailSent && "email"].filter(Boolean).join(", ") || "in-app" },
                  ]} />
              </Card>
              <Card title="Consent records">
                <Table rows={d.consents} empty="None recorded."
                  columns={[
                    { label: "When", render: (c) => fmtDate(c.createdAt) },
                    { label: "Type", render: (c) => c.type.replaceAll("_", " ") },
                    { label: "Version", render: (c) => c.version },
                    { label: "Given", render: (c) => (c.granted ? "Yes" : "Declined") },
                  ]} />
              </Card>
            </div>
            <Card title="Staff changes to this account">
              <AuditList entries={d.staffActions} />
            </Card>
          </>
        );
      }}
    </Loading>
  );
}

/**
 * The label photo a scan was made from, to check against the bottle it found. Admin staff see it
 * (the link works for 15 minutes: reload the page for a fresh one); support staff see only
 * whether there is one. Photos are kept 90 days.
 */
function ScanPhoto({ scan }) {
  if (scan.photoUrl) {
    return (
      <a href={scan.photoUrl} target="_blank" rel="noreferrer" title="Open the full photo">
        <img src={scan.photoUrl} alt="Label photo" className="scan-photo" loading="lazy" />
      </a>
    );
  }
  if (scan.hasPhoto) return <span className="muted">Admin staff can see it</span>;
  return <span className="muted">None</span>;
}
