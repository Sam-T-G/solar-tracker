// Reads the listener's settings on the VM: the relay's address from the instance metadata, and the bot
// token and bridge key from Secret Manager with the VM's service account (an access token from the
// metadata server, then secretmanager.googleapis.com's versions/latest:access). No gcloud, and neither
// secret is written to disk or logged.
//
// Start-up failures are retried here with backoff (1 s doubling to 60 s), so a short network or metadata
// outage never leaves systemd giving up on the unit. A 403 or 404 from Secret Manager (no access, or no
// such secret) is retried for 15 minutes, then reading stops with code 78, which systemd won't restart.
export async function readSecrets({
  env = process.env,
  metadataBase = 'http://metadata.google.internal/computeMetadata/v1/',
  secretsBase = 'https://secretmanager.googleapis.com/v1/',
  retryMs = (n) => Math.min(60000, 1000 * 2 ** n), giveUpMs = 15 * 60000,
  now = () => Date.now(), log = (s) => console.log(s), wait = (ms) => new Promise((ok) => setTimeout(ok, ms)),
} = {}) {
  const md = async (path) => {
    const r = await fetch(metadataBase + path, { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error(`metadata ${path}: ${r.status}`);
    return r;
  };
  const secret = async (project, name, token) => {
    const r = await fetch(`${secretsBase}projects/${project}/secrets/${encodeURIComponent(name)}/versions/latest:access`, { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw Object.assign(new Error(`Secret Manager answered ${r.status} for ${name}`), { status: r.status });
    const j = await r.json();
    return Buffer.from(j.payload.data, 'base64').toString('utf8').trim();
  };
  let firstDenied = null;
  for (let n = 0; ; n++) {
    try {
      let { RELAY_URL: relayUrl, BRIDGE_KEY: bridgeKey, DISCORD_TOKEN: token } = env;
      if (!relayUrl) relayUrl = (await (await md('instance/attributes/relay-url')).text()).trim();
      if (!bridgeKey || !token) {
        const project = (await (await md('project/project-id')).text()).trim();
        const access = (await (await md('instance/service-accounts/default/token')).json()).access_token;
        token = token || await secret(project, env.TOKEN_SECRET || 'discord-bot-solar', access);
        bridgeKey = bridgeKey || await secret(project, env.KEY_SECRET || 'discord-bridge-key-solar', access);
      }
      return { relayUrl, bridgeKey, token };
    } catch (e) {
      if (e.status === 403 || e.status === 404) {
        firstDenied = firstDenied ?? now();
        if (now() - firstDenied >= giveUpMs) throw Object.assign(new Error(`${e.message} for 15 minutes; check the secret exists and the VM's service account can read it`), { code: 78 });
      }
      log(`settings not read yet (${e.message}); trying again`);
      await wait(retryMs(n));
    }
  }
}
