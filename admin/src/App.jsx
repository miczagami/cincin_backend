import { createContext, useContext, useEffect, useState } from "react";
import { HashRouter, NavLink, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { api, hasTokens, setOnSignedOut, signOut } from "./api.js";
import Login from "./pages/Login.jsx";
import Overview from "./pages/Overview.jsx";
import Users from "./pages/Users.jsx";
import UserDetail from "./pages/UserDetail.jsx";
import Clubs from "./pages/Clubs.jsx";
import Retailers from "./pages/Retailers.jsx";
import ClubDetail from "./pages/ClubDetail.jsx";
import Settings from "./pages/Settings.jsx";
import Config from "./pages/Config.jsx";
import Announcements from "./pages/Announcements.jsx";
import AuditLog from "./pages/AuditLog.jsx";
import Jobs from "./pages/Jobs.jsx";
import JobDetail from "./pages/JobDetail.jsx";

const StaffContext = createContext(null);
/** The signed-in staff member: { id, email, role }. */
export const useStaff = () => useContext(StaffContext);
export const isAdmin = (staff) => staff?.role === "ADMIN";

export default function App() {
  const [staff, setStaff] = useState(null);
  const [checking, setChecking] = useState(hasTokens());

  useEffect(() => {
    setOnSignedOut(() => setStaff(null));
    if (!hasTokens()) return;
    api.get("/admin/me")
      .then(({ staff: me }) => setStaff(me))
      .catch(() => signOut())
      .finally(() => setChecking(false));
  }, []);

  if (checking) return <p className="muted center">Loading…</p>;
  if (!staff) return <Login onSignedIn={setStaff} />;

  return (
    <StaffContext.Provider value={staff}>
      <HashRouter>
        <Shell staff={staff} onSignOut={async () => { await signOut(); setStaff(null); }} />
      </HashRouter>
    </StaffContext.Provider>
  );
}

/**
 * The dashboard's frame: the menu beside the page on a wide screen. On a phone the menu folds into
 * a bar at the top, opened with its button, and closes again on going to a page.
 */
function Shell({ staff, onSignOut }) {
  const admin = isAdmin(staff);
  const [menuOpen, setMenuOpen] = useState(false);
  const location = useLocation();
  useEffect(() => { setMenuOpen(false); }, [location.pathname]);

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">CinCin <span>Admin</span></div>
        <button type="button" className="menu-button" aria-expanded={menuOpen} aria-controls="menu"
          onClick={() => setMenuOpen((open) => !open)}>
          {menuOpen ? "Close" : "Menu"}
        </button>
      </header>
      <nav id="menu" className={`sidebar${menuOpen ? " open" : ""}`}>
        <div className="brand">CinCin <span>Admin</span></div>
        <p className="nav-label">Support</p>
        <NavLink to="/" end>Overview</NavLink>
        <NavLink to="/users">Players</NavLink>
        <NavLink to="/clubs">Cellar Clubs</NavLink>
        <NavLink to="/retailers">Retailers</NavLink>
        <p className="nav-label">App</p>
        <NavLink to="/settings">Settings &amp; flags</NavLink>
        <NavLink to="/jobs">Scheduled jobs</NavLink>
        <NavLink to="/config">Configuration</NavLink>
        {admin && <NavLink to="/announcements">Announcements</NavLink>}
        {admin && <NavLink to="/audit-log">Audit log</NavLink>}
        <div className="whoami">
          <div>{staff.email}</div>
          <div className="muted">{admin ? "Admin" : "Support"}</div>
          <button className="btn btn-link" onClick={onSignOut}>Sign out</button>
        </div>
      </nav>
      <main className="content">
        <Routes>
          <Route path="/" element={<Overview />} />
          <Route path="/users" element={<Users />} />
          <Route path="/users/:id" element={<UserDetail />} />
          <Route path="/clubs" element={<Clubs />} />
          <Route path="/clubs/:id" element={<ClubDetail />} />
          <Route path="/retailers" element={<Retailers canEdit={admin} />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="/jobs" element={<Jobs />} />
          <Route path="/jobs/:name" element={<JobDetail />} />
          <Route path="/config" element={<Config />} />
          {admin && <Route path="/announcements" element={<Announcements />} />}
          {admin && <Route path="/audit-log" element={<AuditLog />} />}
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>
    </div>
  );
}
