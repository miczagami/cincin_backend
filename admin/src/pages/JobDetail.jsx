import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { isAdmin, useStaff } from "../App.jsx";
import { api } from "../api.js";
import { ActionButton, Badge, Card, Facts, Loading, Table, fmtDate, useFlash, useLoad } from "../ui.jsx";
import { RunStatus, ScheduleCell, SchedulerNote } from "./Jobs.jsx";

const duration = (ms) => (ms == null ? "—" : ms < 1000 ? `${ms} ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 60000)} min`);

function ScheduleForm({ job, onSaved }) {
  const [value, setValue] = useState(job.schedule || job.customSchedule || job.defaultSchedule);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.patch(`/admin/jobs/${job.name}`, { schedule: value });
      onSaved("Schedule saved.");
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="inline" onSubmit={save}>
      <input type="text" value={value} onChange={(e) => setValue(e.target.value)} aria-label="Schedule" maxLength={100} />
      <button className="btn btn-primary" type="submit" disabled={busy || value.trim() === (job.customSchedule || job.defaultSchedule)}>Save schedule</button>
      {error && <p className="error">{error}</p>}
    </form>
  );
}

export default function JobDetail() {
  const { name } = useParams();
  const staff = useStaff();
  const state = useLoad(() => api.get(`/admin/jobs/${name}`), [name]);
  const [flash, setFlash] = useFlash();
  const done = (message) => () => { setFlash(message); state.reload(); };

  // While a run is going, look again every few seconds to show how it ended
  const running = state.data?.job.running;
  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(state.reload, 3000);
    return () => clearInterval(timer);
  }, [running, state.reload]);

  return (
    <Loading state={state}>
      {(d) => {
        const job = d.job;
        const path = `/admin/jobs/${job.name}`;
        const changed = !job.enabled || job.customSchedule;
        return (
          <>
            <p className="crumbs"><Link to="/jobs">Scheduled jobs</Link> /</p>
            <h1>{job.label} {!job.enabled && <Badge tone="warn">Off</Badge>} {job.running && <Badge tone="info">Running</Badge>}</h1>
            {flash}
            <SchedulerNote data={d} />

            {isAdmin(staff) && (
              <div className="actions">
                <ActionButton label="Run now" tone="primary" disabled={job.running}
                  confirm={`${job.about} It runs once now, on this server, whether or not the job is on.`}
                  run={() => api.post(`${path}/run`)} onDone={done("Started. Its run shows below when it ends.")} />
                {job.enabled ? (
                  <ActionButton label="Turn off" tone="warn"
                    confirm="It stops running on its schedule, on every server, until it's turned on again. You can still run it now."
                    run={() => api.patch(path, { enabled: false })} onDone={done("Turned off.")} />
                ) : (
                  <ActionButton label="Turn on"
                    confirm={`It runs on its schedule again: ${job.customSchedule || job.defaultSchedule}.`}
                    run={() => api.patch(path, { enabled: true })} onDone={done("Turned on.")} />
                )}
                {changed && (
                  <ActionButton label="Reset to default"
                    confirm={`It runs on its default schedule again (${job.defaultSchedule}), and is on.`}
                    run={() => api.del(path)} onDone={done("Back on its default schedule.")} />
                )}
              </div>
            )}

            <div className="grid">
              <Card title="Job">
                <Facts rows={[
                  ["What it does", job.about],
                  ["Name", <code>{job.name}</code>],
                  ["Schedule", <ScheduleCell job={job} />],
                  ["Default schedule", <code>{job.defaultSchedule}</code>],
                  ["Next run", fmtDate(job.nextRunAt)],
                  ["Last run", <><RunStatus run={job.lastRun} /> {job.lastRun && fmtDate(job.lastRun.startedAt)}</>],
                  job.changedAt && ["Changed", fmtDate(job.changedAt)],
                ]} />
              </Card>
              {isAdmin(staff) && (
                <Card title="Change its schedule">
                  <p className="muted small">
                    Five fields: minute, hour, day of month, month, day of week, in {d.timeZone}. For example <code>0 * * * *</code> is
                    every hour on the hour, <code>30 3 * * *</code> is 3:30 am daily, <code>0 9 * * 1</code> is Mondays at 9 am.
                    It applies on every server within 30 seconds.
                  </p>
                  <ScheduleForm key={job.schedule} job={job} onSaved={(m) => done(m)()} />
                </Card>
              )}
            </div>

            <Card title="Runs in the last 30 days">
              <Table
                rows={d.runs}
                empty="No runs yet."
                columns={[
                  { label: "Started", render: (r) => fmtDate(r.startedAt) },
                  { label: "How", render: (r) => (r.trigger === "manual" ? <>Run now{r.triggeredById && <> by <Link to={`/users/${r.triggeredById}`}>staff</Link></>}</> : "On its schedule") },
                  { label: "Result", render: (r) => <RunStatus run={r} /> },
                  { label: "Took", render: (r) => duration(r.durationMs) },
                  { label: "Error", render: (r) => (r.error ? <code className="small">{r.error}</code> : "—") },
                ]}
              />
            </Card>
          </>
        );
      }}
    </Loading>
  );
}
