import { useState } from "react";
import { api } from "../api.js";
import { AuditList, Card, Loading, useLoad } from "../ui.jsx";

export default function AuditLog() {
  const [before, setBefore] = useState([]); // the cursors of the pages before this one
  const cursor = before[before.length - 1];
  const state = useLoad(() => api.get(`/admin/audit-log?limit=50${cursor ? `&before=${cursor}` : ""}`), [cursor]);
  return (
    <>
      <h1>Audit log</h1>
      <p className="muted">Every change staff made through this dashboard, and staff roles granted with the script. Newest first.</p>
      <Card>
        <Loading state={state}>
          {({ entries, nextBefore }) => (
            <>
              <AuditList entries={entries} />
              <div className="pager">
                <button className="btn" disabled={!before.length} onClick={() => setBefore(before.slice(0, -1))}>Newer</button>
                <button className="btn" disabled={!nextBefore} onClick={() => setBefore([...before, nextBefore])}>Older</button>
              </div>
            </>
          )}
        </Loading>
      </Card>
    </>
  );
}
