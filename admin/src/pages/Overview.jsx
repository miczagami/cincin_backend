import { Link } from "react-router-dom";
import { api } from "../api.js";
import { Card, Loading, useLoad } from "../ui.jsx";

const TILES = [
  ["players", "Players", "Open accounts"],
  ["pro", "Pro", "Paid, trial or comped"],
  ["comped", "Comped Pro", "Given by staff, running now"],
  ["signUpsWeek", "Sign-ups", "Last 7 days"],
  ["gamesDay", "Games", "Started in the last 24 hours"],
  ["liveGames", "Live games", "In progress now"],
  ["clubs", "Cellar Clubs", "Not archived"],
  ["deletedInGrace", "Deleted, restorable", "In the grace period"],
];

export default function Overview() {
  const state = useLoad(() => api.get("/admin/overview"));
  return (
    <>
      <h1>Overview</h1>
      <Loading state={state}>
        {(o) => (
          <>
            {o.maintenanceMode && (
              <p className="banner banner-danger">Maintenance mode is on: players can't use the app. <Link to="/settings">Settings</Link></p>
            )}
            <div className="tiles">
              {TILES.map(([key, label, hint]) => (
                <div className="tile" key={key}>
                  <div className="tile-value">{o[key].toLocaleString()}</div>
                  <div className="tile-label">{label}</div>
                  <div className="tile-hint">{hint}</div>
                </div>
              ))}
            </div>
            <Card title="Common support requests">
              <ul className="howto">
                <li><b>Can't sign in / lost access:</b> find the player, check their account isn't deleted, then <i>Sign out everywhere</i> if they think someone else is signed in.</li>
                <li><b>Deleted my account by mistake:</b> answer only a request from the account's own email, then <i>Restore account</i> (within the grace period).</li>
                <li><b>Verification email never arrived:</b> <i>Resend verification</i>. Only mark the email verified once the player has replied from that address.</li>
                <li><b>Charged / refund:</b> refunds are in Stripe (the player's page links to their Stripe customer). Comp Pro only for players without a paid subscription.</li>
                <li><b>Club admin left / wants to hand over:</b> open the club, <i>Hand over</i> to a current member.</li>
              </ul>
            </Card>
          </>
        )}
      </Loading>
    </>
  );
}
