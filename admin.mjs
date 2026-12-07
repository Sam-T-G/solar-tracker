#!/usr/bin/env node
// Club allowlists and agent tokens, from a laptop signed in to gcloud as a project owner.
// Writes Firestore directly, so it works before anyone can sign in through Google.
//
//   node admin.mjs members <club>                       list a club's allowlist
//   node admin.mjs add <club> <email> <name>            put someone on a club's list
//   node admin.mjs remove <club> <email>                take them off
//   node admin.mjs agent-token <email> <name> <label>   mint an agent token for that person (printed once)
//
// Clubs: gdg, acm, explorai, solar (the Solar Tracker portal). Admins named in the service's ADMINS belong to every club already.
import { execFileSync } from 'node:child_process';
process.env.STORE_ACCESS_TOKEN = execFileSync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8' }).trim();
process.env.GOOGLE_CLOUD_PROJECT = process.env.GOOGLE_CLOUD_PROJECT || 'rcc-deck-relay';
process.env.REVIEW_STORE = 'firestore';
const auth = await import('./lib/auth.mjs');
const [cmd, ...a] = process.argv.slice(2);
const by = execFileSync('gcloud', ['config', 'get-value', 'account'], { encoding: 'utf8' }).trim();
if (cmd === 'members') console.table(await auth.members(a[0]));
else if (cmd === 'add') { await auth.setMember(a[0], a[1], a.slice(2).join(' '), by); console.table(await auth.members(a[0])); }
else if (cmd === 'remove') { await auth.setMember(a[0], a[1], '', by, true); console.table(await auth.members(a[0])); }
else if (cmd === 'agent-token') { console.log(await auth.mintAgent(a[0].toLowerCase(), a[1], a.slice(2).join(' ') || 'agent')); }
else { console.log('usage: node admin.mjs members <club> | add <club> <email> <name> | remove <club> <email> | agent-token <email> <name> <label>'); process.exit(2); }
