// MCP server for project portals at /portal/mcp (Streamable HTTP, stateless), so Claude Code and
// other MCP clients can catch up on a project, write notes, answer requests, and publish decisions.
// Auth: "Authorization: Bearer <agent token>" from the portal's "Connect an agent". Everything an
// agent writes is marked as that person's agent.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import * as auth from './auth.mjs';
import * as P from './projects.mjs';
import * as D from './portaldoc.mjs';
import * as github from './github.mjs';
import * as M from './metrics.mjs';

// Team ids and names come from projects.mjs, so a renamed team changes here too.
const TEAM_IDS = [...new Set(Object.values(P.PROJECTS).flatMap((p) => P.teamIds(p)))];
const SOLAR = P.PROJECTS.solar.teams.map((t) => t.name);
const INSTRUCTIONS = `Project portals for RCC club projects (the Solar Tracker first). Teams (${SOLAR.join(', ')}) keep progress notes, meeting notes, decisions, and test records here, ask each other for things through requests, and talk in channels. GitHub holds the code and the issue board; the portal holds the notes and conversation.
Start with get_brief to see what changed. When you take a request, claim it, do the work, then resolve it with a note saying what changed and a link (commit or issue). If you cannot do it, reply saying why.
When you edit a doc, read it first and pass base (the body as you read it) so people typing in it keep their words.
Publishing: decided decisions and finished test records marked ready go to the public repo. Use get_publish_queue, skip any item with names_found until a person removes the names, commit the markdown, then call mark_published with the path and commit.
Write plainly. Never put emails, phone numbers, or secrets in the portal.`;

function text(obj) { return { content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] }; }
function err(m) { return { content: [{ type: 'text', text: m }], isError: true }; }
const projectArg = { project: z.enum(Object.keys(P.PROJECTS)).default('solar').describe('Which project portal') };

function build(who) {
  const s = new McpServer({ name: 'rcc-project-portal', version: '1.0.0' }, { instructions: INSTRUCTIONS });
  const proj = (id) => { const p = P.project(id || 'solar'); if (!p) throw new D.PortalError('no such project'); if (!who.clubs.includes(p.club)) throw new D.PortalError(`You (${who.name}) are not on the ${p.name} member list.`); return p; };
  const run = (fn) => async (a) => { try { return text(await fn(a)); } catch (e) { if (e instanceof D.PortalError) return err(e.message); throw e; } };
  const op = (name, map) => run(async (a) => ({ ok: true, result: await D.apply(proj(a.project), who, { op: name, ...map(a) }) }));
  const team = z.enum(TEAM_IDS), channel = z.enum(['all', ...TEAM_IDS]);

  s.registerTool('get_brief', { title: 'Catch up', description: 'What changed since a time (default: the last 7 days): docs, open requests, each team\'s status, new chat messages, and the publish queue.', inputSchema: { ...projectArg, since: z.string().optional().describe('ISO time') } },
    run(async (a) => D.brief(proj(a.project), a.since)));
  s.registerTool('get_index', { title: 'Read the index', description: 'Everything in the project index: people and their teams, team status, every doc (without bodies), every request with replies, channel activity.', inputSchema: { ...projectArg } },
    run(async (a) => D.snapshot(proj(a.project))));
  s.registerTool('get_github', { title: 'GitHub state', description: 'Milestones with open and closed counts, issues and pull requests with labels, recent commits, from the project repo.', inputSchema: { ...projectArg } },
    run(async (a) => github.summary(proj(a.project).repo)));
  s.registerTool('read_doc', { title: 'Read a doc', description: 'A doc\'s fields, markdown body, and comments.', inputSchema: { ...projectArg, id: z.string() } },
    run(async (a) => D.readDoc(proj(a.project), a.id)));
  s.registerTool('create_doc', {
    title: 'Create a doc', description: 'A progress note, meeting notes, doc, decision, or test record. Without body it starts from the kind\'s template.',
    inputSchema: { ...projectArg, kind: z.enum(['progress', 'meeting', 'doc', 'decision', 'test']), title: z.string(), teams: z.array(team).optional(), date: z.string().optional().describe('YYYY-MM-DD'), issue: z.number().int().optional().describe('GitHub issue number'), body: z.string().optional() },
  }, op('doc_create', (a) => ({ kind: a.kind, title: a.title, teams: a.teams, date: a.date, issue: a.issue, body: a.body })));
  s.registerTool('write_doc', { title: 'Edit a doc body', description: 'Replace a doc\'s markdown body. Pass base, the body exactly as you read it, so only your change is applied.', inputSchema: { ...projectArg, id: z.string(), text: z.string(), base: z.string().optional() } },
    op('doc_write', (a) => ({ id: a.id, text: a.text, base: a.base })));
  s.registerTool('update_doc', {
    title: 'Change a doc\'s fields', description: 'Title, teams, date, linked issue, archived, or status (decision: open or decided; test: pending, pass, or fail).',
    inputSchema: { ...projectArg, id: z.string(), title: z.string().optional(), teams: z.array(team).optional(), date: z.string().optional(), issue: z.number().int().optional(), status: z.string().optional(), archived: z.boolean().optional() },
  }, op('doc_update', (a) => ({ id: a.id, title: a.title, teams: a.teams, date: a.date, issue: a.issue, status: a.status, archived: a.archived })));
  s.registerTool('comment', { title: 'Comment on a doc', description: 'Add a comment under a doc. @Name or @team notifies them.', inputSchema: { ...projectArg, id: z.string(), text: z.string() } },
    op('doc_comment', (a) => ({ id: a.id, text: a.text })));
  s.registerTool('read_channel', { title: 'Read a channel', description: 'Messages in a channel (all, or a team id) for a month (default: this month).', inputSchema: { ...projectArg, channel, month: z.string().optional().describe('YYYYMM'), since: z.string().optional(), limit: z.number().int().optional() } },
    run(async (a) => D.readChannel(proj(a.project), a.channel, a)));
  s.registerTool('post_message', { title: 'Post a message', description: 'Post in a channel. @Name, @team, or @everyone notifies people.', inputSchema: { ...projectArg, channel, text: z.string(), reply_to: z.string().optional().describe('Message id this answers (same month)') } },
    op('message', (a) => ({ channel: a.channel, text: a.text, replyTo: a.reply_to ? { id: a.reply_to } : null })));
  s.registerTool('create_request', { title: 'Ask a team for something', description: 'A request from one team to another, like "CAD asks Circuitry for the motor shaft diameter".', inputSchema: { ...projectArg, to: team, from: team.optional(), title: z.string(), text: z.string().optional(), due: z.string().optional().describe('YYYY-MM-DD') } },
    op('request_create', (a) => ({ to: a.to, from: a.from, title: a.title, text: a.text, due: a.due })));
  s.registerTool('claim_request', { title: 'Claim a request', description: 'Show people you are working on it (or release it).', inputSchema: { ...projectArg, id: z.string(), release: z.boolean().optional() } },
    op('request_claim', (a) => ({ id: a.id, release: a.release })));
  s.registerTool('resolve_request', { title: 'Resolve a request', description: 'Mark it done with a note saying what changed, and a link to the commit or issue.', inputSchema: { ...projectArg, id: z.string(), note: z.string(), link: z.string().optional() } },
    op('request_resolve', (a) => ({ id: a.id, note: a.note, link: a.link })));
  s.registerTool('reply_request', { title: 'Reply to a request', description: 'Reply in a request\'s thread.', inputSchema: { ...projectArg, id: z.string(), text: z.string() } },
    op('request_reply', (a) => ({ id: a.id, text: a.text })));
  s.registerTool('set_team_status', { title: 'Set a team\'s status', description: 'The team\'s "working on" and "blocked on" lines on the home page.', inputSchema: { ...projectArg, team, now: z.string().optional(), blocked: z.string().optional() } },
    op('team_status', (a) => ({ team: a.team, now: a.now, blocked: a.blocked })));
  s.registerTool('get_publish_queue', { title: 'Publish queue', description: 'Decided decisions and finished test records marked ready for the repo, as markdown, with any member names found in them.', inputSchema: { ...projectArg } },
    run(async (a) => { const p = proj(a.project); return D.publishQueue(p, (await auth.members(p.club)).map((m) => m.name)); }));
  s.registerTool('mark_published', { title: 'Mark published', description: 'After committing a queued doc to the repo: the file path and commit id.', inputSchema: { ...projectArg, id: z.string(), path: z.string(), commit: z.string() } },
    op('published', (a) => ({ id: a.id, path: a.path, commit: a.commit })));
  s.registerTool('set_status', { title: 'Show what you are doing', description: 'A short live line people see in the portal ("writing the Software progress note"). Clears after two minutes; empty clears it.', inputSchema: { ...projectArg, doing: z.string() } },
    op('activity', (a) => ({ doing: a.doing })));
  s.registerTool('get_metrics', { title: 'Contribution counts', description: 'Counts per person, team, or day for a date range (default: the last 30 days): notes, words, comments, chat, requests, Discord updates, drafts checked, and more, with a per-day series. No message text.', inputSchema: { ...projectArg, from: z.string().optional().describe('YYYY-MM-DD'), to: z.string().optional().describe('YYYY-MM-DD'), by: z.enum(['person', 'team', 'day']).optional(), person: z.string().optional().describe('A person key, to see only them') } },
    run(async (a) => M.query(proj(a.project), a)));
  return s;
}

export async function handle(req, res, url) {
  if (url.pathname !== '/portal/mcp') return false;
  const who = await auth.identify(req.headers.authorization || '');
  // Agent tokens only, so everything written here is marked as an agent's.
  if (!who || who.via !== 'agent') { res.writeHead(401, { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer' }); res.end(JSON.stringify({ error: 'an agent token is needed (Authorization: Bearer a1_...)' })); return true; }
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); res.end(); return true; }
  const server = build(who);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res);
  return true;
}
