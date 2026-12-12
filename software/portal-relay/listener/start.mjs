// Starts the listener on the VM (systemd runs this; see README.md). secrets.mjs reads the relay's address,
// the bot token, and the bridge key, retrying until it can; for a local run, RELAY_URL, DISCORD_TOKEN, and
// BRIDGE_KEY in the environment are used as they are.
//
//   RELAY_URL       the relay's address (else the VM's `relay-url` metadata attribute)
//   TOKEN_SECRET    Secret Manager secret with the bot token (default discord-bot-solar)
//   KEY_SECRET      Secret Manager secret with the bridge key (default discord-bridge-key-solar)
import { startListener } from './listener.mjs';
import { readSecrets } from './secrets.mjs';

const exit = (code) => { process.exitCode = code; setTimeout(() => process.exit(code), 1000).unref(); };
try {
  const { relayUrl, bridgeKey, token } = await readSecrets();
  const l = startListener({ relayUrl, bridgeKey, token, apiBase: process.env.DISCORD_API_BASE || undefined, exit });
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { l.stop(); exit(0); });
} catch (e) {
  console.error('listener did not start: ' + e.message);
  exit(e.code === 78 ? 78 : 1);
}
