#!/bin/sh
# Deploy (or redeploy) the relay to Cloud Run. Always names the project, so it
# never lands in whatever project gcloud happens to point at.
set -eu
PROJECT=${PROJECT:-rcc-deck-relay}
REGION=${REGION:-us-west1}
cd "$(dirname "$0")"
# Review v2: ADMINS manage the club allowlists and belong to every club; the session-signing key lives
# in Secret Manager (review-session-secret), never in a file or a plain environment variable.
# ADMINS is never written in this repo: pass it (ADMINS=a@x.com,b@y.com ./deploy.sh) or keep what the
# live service already has.
if [ -z "${ADMINS:-}" ]; then
  ADMINS=$(gcloud run services describe deck-relay --project "$PROJECT" --region "$REGION" --format json 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const e=JSON.parse(s).spec.template.spec.containers[0].env||[];process.stdout.write((e.find(x=>x.name==="ADMINS")||{}).value||"")}catch{}})')
fi
[ -n "$ADMINS" ] || { echo "Set ADMINS to the admin emails (comma separated) for the first deploy." >&2; exit 1; }
# RELAY_URL: the address Discord sends Connect Discord back to (must match the redirect saved in the
# developer portal exactly), so it never depends on which of the service's two URLs a browser used.
ENVS="^|^ADMINS=$ADMINS|RELAY_URL=https://deck-relay-954308885597.us-west1.run.app"
SECRETS="SESSION_SECRET=review-session-secret:latest"
# Project portals: people's keys come from their own secret (PORTAL.md). Each Discord piece is mounted only
# if its secret exists (PORTAL.md "Set up the Discord bot"): the old webhook, the bot token, the channel
# ids, the key Cloud Scheduler sends to /discord/sync, the Anthropic key that sorts #updates, the
# application's OAuth2 client secret for the Connect Discord button, and the key the chat bridge's
# listener sends to /discord/events. github-token is a read-only GitHub token so the portal's GitHub panel
# is not limited to 60 requests an hour on Cloud Run's shared address.
mount() { if gcloud secrets describe "$2" --project "$PROJECT" >/dev/null 2>&1; then SECRETS="$SECRETS,$1=$2:latest"; fi; }
mount PORTAL_KEY_SECRET portal-key-secret
mount DISCORD_WEBHOOK_SOLAR discord-webhook-solar
mount DISCORD_BOT_SOLAR discord-bot-solar
mount DISCORD_CHANNELS_SOLAR discord-channels-solar
mount DISCORD_SYNC_KEY_SOLAR discord-sync-key-solar
mount ANTHROPIC_API_KEY anthropic-api-key
mount DISCORD_OAUTH_SECRET_SOLAR discord-oauth-solar
mount DISCORD_BRIDGE_KEY_SOLAR discord-bridge-key-solar
mount GITHUB_TOKEN github-token
ENVFLAG="--update-env-vars=$ENVS --set-secrets=$SECRETS"
node test.mjs && node test-v2.mjs && node test-portal.mjs && node test-bridge.mjs && node test-intake.mjs && node test-access.mjs && node listener/test.mjs  # local checks first
gcloud run deploy deck-relay --project "$PROJECT" --region "$REGION" --source . \
  --allow-unauthenticated $ENVFLAG \
  --max-instances 1 --min-instances 0 \
  --concurrency 1000 --cpu 1 --memory 256Mi \
  --timeout 3600 --quiet
URL=$(gcloud run services describe deck-relay --project "$PROJECT" --region "$REGION" --format 'value(status.url)')
node test.mjs "$URL"               # the same checks against the live relay
node test-portal.mjs "$URL"        # the portal answers (sign-in required, app served)
# v2 live: mints test sessions with the real key (read here, never written down) and cleans up after.
SESSION_SECRET=$(gcloud secrets versions access latest --secret review-session-secret --project "$PROJECT") ADMIN_EMAIL=${ADMINS%%,*} \
  STORE_ACCESS_TOKEN=$(gcloud auth print-access-token) node test-v2.mjs "$URL"
echo "Relay live at $URL"
