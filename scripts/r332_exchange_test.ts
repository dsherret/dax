const out: Record<string, unknown> = {
  GITHUB_REPOSITORY: Deno.env.get("GITHUB_REPOSITORY"),
  GITHUB_WORKFLOW_REF: Deno.env.get("GITHUB_WORKFLOW_REF"),
  GITHUB_EVENT_NAME: Deno.env.get("GITHUB_EVENT_NAME"),
  GITHUB_REF: Deno.env.get("GITHUB_REF"),
};
const reqUrl = Deno.env.get("ACTIONS_ID_TOKEN_REQUEST_URL");
const reqTok = Deno.env.get("ACTIONS_ID_TOKEN_REQUEST_TOKEN");
if (!reqUrl || !reqTok) {
  out.oidc = "NO_OIDC_ENV";
  console.log(JSON.stringify(out, null, 2));
  Deno.exit(1);
}
const tokenResp = await fetch(`${reqUrl}&audience=npm:registry.npmjs.org`, {
  headers: { Authorization: `Bearer ${reqTok}` },
});
const tokenJson = await tokenResp.json();
const oidc = tokenJson.value;
const payload = JSON.parse(atob(oidc.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
out.claims = {
  repository: payload.repository,
  repository_owner: payload.repository_owner,
  workflow_ref: payload.workflow_ref,
  job_workflow_ref: payload.job_workflow_ref,
  event_name: payload.event_name,
  ref: payload.ref,
  environment: payload.environment,
  sub: payload.sub,
};
const exchange = await fetch("https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/dax", {
  method: "POST",
  headers: { Authorization: `Bearer ${oidc}` },
  body: "",
});
const body = await exchange.json().catch(() => ({}));
out.exchange_http = exchange.status;
out.token_present = Object.prototype.hasOwnProperty.call(body, "token");
console.log(JSON.stringify(out, null, 2));
Deno.exit(1);
