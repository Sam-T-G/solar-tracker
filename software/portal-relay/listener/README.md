# Discord listener for the chat bridge

The chat bridge (PORTAL.md "Chat bridge") mirrors portal chat channels and Discord channels both ways. Portal to Discord runs inside the relay. Discord to portal needs a live connection to Discord's gateway, and Cloud Run scales the relay to zero, so this small process holds that connection on a free-tier VM and forwards each message create, edit, and delete in a bridged channel to `POST <relay>/discord/events`.

It also serves the Discord intake (PORTAL.md "Discord"): it forwards each person's new message in #updates and the team channels to the same route, so the relay puts 👀 on it right away, and once those channels have had no new message for 30 seconds it calls `POST <relay>/discord/intake`, which sorts what came in. The 30-second wait runs here because this process is always on and the relay's CPU is throttled between requests. A call that fails isn't retried; the relay's 10-minute sync picks those messages up.

It keeps no data. The bridged channels and the intake channels come from `GET <relay>/discord/bridge-config` at start and every 10 minutes. Events wait in memory only until the relay takes them: at most 500, and none older than 10 minutes (the relay's 10-minute catch-up reads those from Discord instead). Every 2 minutes it POSTs a heartbeat, so the portal's Profile page can say "Chat bridge: live".

- `gateway.mjs`: the gateway client (identify, heartbeat with jitter and ACK check, resume, op 7 and 9, close codes).
- `listener.mjs`: what gets forwarded, the queue, retries, and the heartbeat.
- `secrets.mjs`: reads the relay's address from the VM's metadata and the bot token and the bridge key from Secret Manager with the VM's service account, retrying through outages.
- `start.mjs`: reads the settings with `secrets.mjs`, then starts the listener.
- `discord-listener.service`: the systemd unit.
- `test.mjs`: `node listener/test.mjs` from the repo root (it borrows `ws` from the relay's `node_modules` for the fake gateway).

It runs on Node 22.4 or later and uses Node's built-in `WebSocket` (stable since v22.4.0), so there is nothing to `npm install` on the VM.

## Exit codes

- `78`: Discord or the relay turned it down for good: a bad bot token (401 from `/gateway/bot`, or close code 4004), close codes 4010 to 4014 (4014 means Message Content Intent is off on the Bot page), a bridge key the relay kept refusing for 15 minutes, or a secret the VM couldn't read for 15 minutes. systemd doesn't restart it (`RestartPreventExitStatus=78`); `systemctl status discord-listener` shows it failed and `journalctl -u discord-listener` says why. Fix the cause, then `sudo systemctl restart discord-listener`.
- Anything else that goes wrong at start (the metadata server or Secret Manager not answering, the relay down) is retried inside the listener with backoff up to a minute apart, and a crash is restarted by systemd every 10 seconds with no start limit (`StartLimitIntervalSec=0`), so exit 78 is the only permanent stop.

## Set up the relay side first

1. Give the bot Manage Webhooks. Invite it again with `https://discord.com/oauth2/authorize?client_id=<APP_ID>&scope=bot&permissions=309774584896`, or add Manage Webhooks to the bot's role in Server Settings > Roles. The relay creates one webhook in each bridged Discord channel to post portal messages under each person's name.
2. Pick the Discord channels to bridge. Use separate channels from the alert channels (`all` and `teams`): a channel can be both, and then it gets both the mirrored chat and the alerts. Keep them to channels only club roles can see, since anyone who can see a bridged channel can read that portal chat. Add `bridge` to the channel config, keeping everything already in it:

```sh
printf '%s' '{"guild":"<id>","updates":"<id>","all":"<id>","teams":{"software":"<id>","circuitry":"<id>","cad":"<id>"},"bridge":{"all":"<id>","software":"<id>"}}' | gcloud secrets versions add discord-channels-solar --project rcc-deck-relay --data-file=-
```

3. Create the bridge key, let the relay read it, and deploy the relay:

```sh
openssl rand -hex 32 | tr -d '\n' | gcloud secrets create discord-bridge-key-solar --project rcc-deck-relay --data-file=-
gcloud secrets add-iam-policy-binding discord-bridge-key-solar --project rcc-deck-relay --member serviceAccount:<relay service account> --role roles/secretmanager.secretAccessor
./deploy.sh
```

   (`<relay service account>` is the one PORTAL.md step 5 of "Set up the Discord bot" finds.) Until the listener runs, the 10-minute sync still brings Discord messages in, and portal messages go out right away.

## Create the VM

An e2-micro in `us-west1-b` with a 30 GB standard disk, running Debian 12, under its own service account that can read only the two secrets. It needs internet access to reach Discord and the relay, so it gets an ephemeral external IP (a VM with no external IP would need Cloud NAT). Nothing needs to reach it, so inbound traffic is denied except SSH from Google's IAP range, which is how you get in to install and update it.

```sh
PROJECT=rcc-deck-relay
ZONE=us-west1-b
SA=discord-listener@$PROJECT.iam.gserviceaccount.com
RELAY=$(gcloud run services describe deck-relay --project $PROJECT --region us-west1 --format 'value(status.url)')

gcloud services enable compute.googleapis.com iap.googleapis.com --project $PROJECT

# A service account that can read the bot token and the bridge key, and nothing else.
gcloud iam service-accounts create discord-listener --project $PROJECT --display-name "Discord listener for the chat bridge"
for s in discord-bot-solar discord-bridge-key-solar; do
  gcloud secrets add-iam-policy-binding $s --project $PROJECT --member serviceAccount:$SA --role roles/secretmanager.secretAccessor
done

# No inbound traffic except SSH through IAP (35.235.240.0/20). The deny rule also overrides the default
# network's default-allow-ssh rule, if this project has one, for this VM.
gcloud compute firewall-rules create discord-listener-allow-iap-ssh --project $PROJECT --network default \
  --direction INGRESS --action ALLOW --rules tcp:22 --source-ranges 35.235.240.0/20 --target-tags discord-listener --priority 800
gcloud compute firewall-rules create discord-listener-deny-ingress --project $PROJECT --network default \
  --direction INGRESS --action DENY --rules all --source-ranges 0.0.0.0/0 --target-tags discord-listener --priority 900

# The VM. --scopes cloud-platform lets the service account's own roles decide what it can do (here: read
# two secrets); relay-url is read by start.mjs.
gcloud compute instances create discord-listener --project $PROJECT --zone $ZONE \
  --machine-type e2-micro --image-family debian-12 --image-project debian-cloud \
  --boot-disk-size 30GB --boot-disk-type pd-standard \
  --service-account $SA --scopes cloud-platform \
  --tags discord-listener --shielded-secure-boot \
  --metadata relay-url=$RELAY,enable-oslogin=TRUE
```

## Install the listener

From the repo root:

```sh
gcloud compute scp --project $PROJECT --zone $ZONE --tunnel-through-iap \
  listener/gateway.mjs listener/listener.mjs listener/secrets.mjs listener/start.mjs listener/package.json listener/discord-listener.service \
  discord-listener:~

gcloud compute ssh discord-listener --project $PROJECT --zone $ZONE --tunnel-through-iap --command '
set -eu
NODE=v22.15.1
cd /tmp
curl -fsSLO https://nodejs.org/dist/$NODE/node-$NODE-linux-x64.tar.xz
curl -fsSL https://nodejs.org/dist/$NODE/SHASUMS256.txt | grep " node-$NODE-linux-x64.tar.xz\$" | sha256sum -c -
sudo tar -xJf node-$NODE-linux-x64.tar.xz -C /usr/local --strip-components=1
rm node-$NODE-linux-x64.tar.xz
sudo useradd --system --no-create-home --shell /usr/sbin/nologin discord-listener || true
sudo mkdir -p /opt/discord-listener
sudo install -m 0644 ~/gateway.mjs ~/listener.mjs ~/secrets.mjs ~/start.mjs ~/package.json /opt/discord-listener/
sudo install -m 0644 ~/discord-listener.service /etc/systemd/system/discord-listener.service
sudo systemctl daemon-reload
sudo systemctl enable --now discord-listener
sleep 5
systemctl --no-pager status discord-listener
'
```

`journalctl -u discord-listener` should show `bridge config: N channel(s)` and `gateway: ready`, and Profile > Discord in the portal should say "Chat bridge: live" within 2 minutes. Post a message in a bridged Discord channel and check it shows up in that portal channel.

## Update it

Copy the changed files and restart. Deploy the relay first when both changed (the intake change needs the relay's `/discord/intake` route and the `intake` list in the bridge config; a listener on the old code keeps bridging chat and messages in bridged team channels still get 👀, but #updates messages get none and nothing asks for a run, so every message waits for the 10-minute sync):

```sh
gcloud compute scp --project $PROJECT --zone $ZONE --tunnel-through-iap \
  listener/gateway.mjs listener/listener.mjs listener/secrets.mjs listener/start.mjs listener/package.json listener/discord-listener.service \
  discord-listener:~
gcloud compute ssh discord-listener --project $PROJECT --zone $ZONE --tunnel-through-iap --command '
set -eu
sudo install -m 0644 ~/gateway.mjs ~/listener.mjs ~/secrets.mjs ~/start.mjs ~/package.json /opt/discord-listener/
sudo install -m 0644 ~/discord-listener.service /etc/systemd/system/discord-listener.service
sudo systemctl daemon-reload
sudo systemctl restart discord-listener
'
```

The secrets are read at start. To change the bridge key, change the relay first: add a new version of `discord-bridge-key-solar`, run `./deploy.sh`, and only then `sudo systemctl restart discord-listener`. Between the deploy and the restart the relay turns down the listener's old key, so its events are dropped and the 10-minute catch-up brings those messages in; a listener restarted too early keeps asking for 15 minutes before it stops. A new bot token only needs the new secret version and `sudo systemctl restart discord-listener` (the relay reads it on its next deploy). Debian security updates: `sudo apt-get update && sudo apt-get -y upgrade` over the same SSH, or turn on `unattended-upgrades`.

## Cost

The free tier covers one e2-micro a month in us-west1 and 30 GB of standard disk. Whether an ephemeral external IPv4 address on the free-tier VM is billed is [TBD]: check the project's billing report after the first week. The listener's traffic is small (one gateway connection, a heartbeat every 2 minutes, and one request per chat message). On the relay side each heartbeat is a short Cloud Run request.
