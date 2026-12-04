import { useNavigate } from "react-router-dom";
import { api } from "../api.js";
import { Badge, Card, Loading, Table, fmtDate, useLoad } from "../ui.jsx";

const RUN_TONES = { ok: "ok", error: "danger", running: "info", unfinished: "warn" };
const RUN_LABELS = { ok: "OK", error: "Failed", running: "Running", unfinished: "Cut off" };

/** How a run went, as a badge. */
export const RunStatus = ({ run }) => (run ? <Badge tone={RUN_TONES[run.status] || "neutral"}>{RUN_LABELS[run.status] || run.status}</Badge> : <span className="muted">Never run</span>);

/** The schedule a job runs on now: off, its default, or staff's own. */
export const ScheduleCell = ({ job }) => (
  job.enabled
    ? <><code>{job.schedule}</code>{job.customSchedule && <> <Badge tone="info">Changed</Badge></>}</>
    : <Badge tone="warn">Off</Badge>
);

/** The banner that says the server doesn't run the jobs at all, and where they're timed. */
export const SchedulerNote = ({ data }) => (
  data.schedulerEnabled
    ? <p className="muted small">Schedules are cron expressions (minute, hour, day of month, month, day of week) in the server's time zone, {data.timeZone}. Times below are in yours.</p>
    : <p className="banner banner-danger">This API doesn't run scheduled jobs (CRON_ENABLED is false on Sevalla), so none of them runs on its schedule. You can still run one now.</p>
);

export default function Jobs() {
  const navigate = useNavigate();
  const state = useLoad(() => api.get("/admin/jobs"));
  return (
    <Loading state={state}>
      {(d) => (
        <>
          <h1>Scheduled jobs</h1>
          <SchedulerNote data={d} />
          <Card>
            <Table
              rows={d.jobs.map((job) => ({ ...job, id: job.name }))}
              onRow={(job) => navigate(`/jobs/${job.name}`)}
              columns={[
                { label: "Job", render: (j) => <><strong>{j.label}</strong><div className="muted small">{j.about}</div></> },
                { label: "Schedule", render: (j) => <ScheduleCell job={j} /> },
                { label: "Next run", render: (j) => fmtDate(j.nextRunAt) },
                { label: "Last run", render: (j) => <>{j.running ? <Badge tone="info">Running</Badge> : <RunStatus run={j.lastRun} />} <span className="muted small">{j.lastRun && fmtDate(j.lastRun.startedAt)}</span></> },
              ]}
            />
          </Card>
        </>
      )}
    </Loading>
  );
}
