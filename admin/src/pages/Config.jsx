import { api } from "../api.js";
import { Badge, Card, Facts, Loading, Table, useLoad } from "../ui.jsx";

export default function Config() {
  const state = useLoad(() => api.get("/admin/config"));
  return (
    <>
      <h1>Configuration</h1>
      <p className="muted">
        What the API runs with, from its environment variables on Sevalla. These change only with a change to the environment and a redeploy.
        Secrets are never shown: only whether they are set.
      </p>
      <Loading state={state}>
        {(c) => (
          <>
            <Card title="Integrations">
              <Table rows={c.integrations}
                columns={[
                  { label: "Service", render: (i) => i.name },
                  { label: "", render: (i) => (i.configured ? <Badge tone="ok">Set</Badge> : <Badge tone="danger">Not set</Badge>) },
                  { label: "Note", render: (i) => i.note || "" },
                ]} />
            </Card>
            <div className="grid">
              <Card title="Environment">
                <Facts rows={[
                  ["NODE_ENV", c.environment.nodeEnv],
                  ["App URL", c.environment.appUrl],
                  ["API URL", c.environment.apiUrl],
                  ["CORS origins", c.environment.corsOrigins.join(", ")],
                  ["Client IP header", c.environment.clientIpHeader || "none"],
                  ["Scheduled jobs", c.environment.cronEnabled ? "On" : "Off"],
                  ["Deleted accounts erased after", `${c.environment.accountDeletionGraceDays} days`],
                ]} />
              </Card>
              <Card title="AI models">
                <Facts rows={[
                  ...Object.entries(c.ai.roles).map(([role, r]) => [role, `${r.model} (fallback ${r.fallbackModel}, ${r.timeoutMs / 1000}s)`]),
                  ["Inference region", c.ai.inferenceGeo || "global"],
                ]} />
              </Card>
              <Card title="Consent versions">
                <Facts rows={Object.entries(c.consentVersions).map(([type, v]) => [type.replaceAll("_", " "), v])} />
              </Card>
              <Card title="Limits and prices">
                <Facts rows={[
                  ["Requests per player / 15 min", c.rateLimits.playerMax],
                  ["Requests per IP / 15 min", c.rateLimits.ipMax],
                  ["Sign-in attempts per IP / 15 min", c.rateLimits.authMax],
                  ["Pro monthly", `A$${c.pricing.monthlyPriceAud}`],
                  ["Pro annual (per month)", `A$${c.pricing.annualPriceAud}`],
                ]} />
              </Card>
            </div>
          </>
        )}
      </Loading>
    </>
  );
}
