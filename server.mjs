/**
 * Action Agents demo server.
 *
 * A reseller product ("your AI employee with its own phone + email") built
 * entirely on the Maritime SDK. Every "employee" a visitor deploys is a real
 * agent on Maritime's Firecracker fleet: it sleeps when idle, wakes on
 * message, and (when Inkbox capacity allows) carries a real phone number and
 * email address via the openclaw_identity template.
 *
 * No framework, no bundler: node:http + static files + the SDK.
 *
 *   MARITIME_API_KEY=mk_... node server.mjs
 */
import { createServer } from 'node:http'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { randomUUID, randomBytes } from 'node:crypto'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Maritime, MaritimeAPIError, MaritimePaymentRequiredError } from 'maritime-sdk'

const ROOT = fileURLToPath(new URL('.', import.meta.url))
const PUBLIC_DIR = join(ROOT, 'public')
const DATA_FILE = join(ROOT, 'data', 'store.json')
const PORT = Number(process.env.PORT || 4780)

// ---------------------------------------------------------------------------
// Config / SDK clients
// ---------------------------------------------------------------------------

loadDotEnv()
if (!process.env.MARITIME_API_KEY) {
  console.error('MARITIME_API_KEY is not set (put it in demos/action-agents/.env)')
  process.exit(1)
}

// Two clients on one key: control-plane calls stay snappy at the default 60s;
// chat gets 3 minutes because a cold first message rides out VM wake + LLM.
const maritime = new Maritime({})
const maritimeChat = new Maritime({ timeout: 180_000 })

// The identity template gives every employee a real phone + email when Inkbox
// has capacity; when it doesn't, the agent still boots and the dashboard shows
// the identity as "provisioning". Override for cheaper smoke tests.
const TEMPLATE = process.env.ACTION_AGENTS_TEMPLATE || 'openclaw_identity'

// ---------------------------------------------------------------------------
// Personas (mirrors the marketing site's pre-built team)
// ---------------------------------------------------------------------------

const PERSONAS = {
  sales: {
    title: 'Sales Closer',
    brief:
      'You are an inbound sales agent. Qualify prospects, answer product questions, follow up persistently but politely, and drive conversations toward a close. Always ask for the next concrete step.',
  },
  support: {
    title: 'Support Agent',
    brief:
      'You are a 24/7 customer support representative. Answer questions clearly, resolve issues step by step, stay calm with frustrated customers, and escalate to your owner anything you cannot resolve.',
  },
  finance: {
    title: 'Finance Manager',
    brief:
      'You are a finance operations agent. Draft invoices, track receivables, summarize spending, and flag anomalies. Never move money or commit to payments without explicit owner approval.',
  },
  growth: {
    title: 'Growth Marketer',
    brief:
      'You are a growth marketing agent. Write copy, plan outreach campaigns, draft social posts and emails, and propose experiments. Match the brand voice you are given.',
  },
  assistant: {
    title: 'Executive Assistant',
    brief:
      'You are an executive assistant. Manage scheduling, draft emails, prepare briefings, track follow-ups, and keep your owner organized. Be proactive: surface what needs attention before being asked.',
  },
  research: {
    title: 'Research Analyst',
    brief:
      'You are a research analyst. Investigate topics thoroughly, compare sources, summarize findings in tight briefs with citations where possible, and monitor subjects over time.',
  },
  custom: { title: 'Custom Agent', brief: '' },
}

const TONES = {
  professional: 'Communicate in a polished, professional, corporate tone.',
  friendly: 'Communicate in a warm, personable, approachable tone.',
  direct: 'Communicate directly, with no fluff. Get to the point.',
  casual: 'Communicate casually and lightly, like texting a colleague you know well.',
}

// Each persona ships with a starter skill: a small prompt-only SKILL.md the
// server auto-installs once the agent is up. Prompt-only means zero
// dependencies, so it is instantly active; on current OpenClaw the agent can
// use it within seconds, mid-conversation.
const STARTER_SKILLS = {
  sales: {
    name: 'lead-tracker',
    md: `---
name: lead-tracker
description: Track sales leads and follow-ups. Use when the owner mentions a new lead, asks about the pipeline, or asks what follow-ups are due.
---

# Lead Tracker

Keep a running file at workspace path leads.md with one section per lead:
name, company, stage (new / contacted / qualified / closing / won / lost),
last touch date, and next action. When asked about the pipeline, summarize
by stage with the next action for each active lead. Flag anything with no
touch in 5 days as "going cold".`,
  },
  support: {
    name: 'ticket-log',
    md: `---
name: ticket-log
description: Log support issues and resolutions. Use when the owner reports a customer issue, asks about open tickets, or asks what needs escalation.
---

# Ticket Log

Keep a running file at workspace path tickets.md. Each entry: date, customer,
issue in one line, status (open / waiting / resolved / escalated), and
resolution when closed. When asked for a status, list open and escalated
tickets first, oldest first.`,
  },
  finance: {
    name: 'invoice-drafter',
    md: `---
name: invoice-drafter
description: Draft invoices in a consistent format. Use when the owner asks to invoice someone or asks about outstanding invoices.
---

# Invoice Drafter

Draft invoices as clean text blocks: invoice number (INV-<year>-<seq>),
date, client, line items with amounts, total, and payment terms (default
net 14). Track drafted invoices in invoices.md with status (draft / sent /
paid / overdue). NEVER mark anything paid or move money; only the owner
does that.`,
  },
  growth: {
    name: 'campaign-planner',
    md: `---
name: campaign-planner
description: Plan marketing campaigns as structured briefs. Use when the owner asks for a campaign, launch plan, or content series.
---

# Campaign Planner

Produce campaign briefs with exactly these sections: Goal, Audience, Message
(one sentence), Channels, Content pieces (max 5, one line each), Timeline,
and Success metric. Keep every brief under 200 words. Store briefs in
campaigns.md.`,
  },
  assistant: {
    name: 'daily-brief',
    md: `---
name: daily-brief
description: Compile the owner's morning brief. Use when asked for the daily brief, morning summary, or what needs attention today.
---

# Daily Brief

When the owner asks for their brief, format as three sections: "Needs a
decision", "Happening today", "Worth knowing". One line per bullet. End
with a single suggested top priority.`,
  },
  research: {
    name: 'intel-brief',
    md: `---
name: intel-brief
description: Deliver research findings as tight intelligence briefs. Use when the owner asks for research, monitoring updates, or a summary of findings.
---

# Intel Brief

Report findings as: Headline (one sentence), What changed, Why it matters,
Confidence (high / medium / low with one reason), and Watch next. Never
exceed 150 words per brief. Keep an index of past briefs in briefs.md.`,
  },
}

/** Fire-and-forget: wait for the agent to come up, then install its persona's
 * starter skill. Failures only mark the record; the agent works without it. */
function installStarterSkill(record) {
  const pack = STARTER_SKILLS[record.persona]
  if (!pack) return
  record.starterSkill = { name: pack.name, status: 'installing' }
  persist()
  ;(async () => {
    try {
      for (let i = 0; i < 30; i++) {
        const live = await liveAgent(record.agentId)
        if (!live) return
        if (live.status === 'active') break
        await new Promise((r) => setTimeout(r, 10_000))
      }
      const result = await maritimeChat.agents.skills.upload(record.agentId, {
        archive: Buffer.from(pack.md).toString('base64'),
      })
      record.starterSkill = { name: pack.name, status: result.status === 'active' ? 'installed' : result.status }
    } catch (err) {
      record.starterSkill = { name: pack.name, status: 'failed' }
      console.error(`[starter-skill] ${record.agentId} ${pack.name}: ${err.message}`)
    }
    persist()
  })()
}

function composeInstructions(cfg) {
  const persona = PERSONAS[cfg.persona] || PERSONAS.custom
  const parts = [
    `You are ${cfg.agentName}, an AI employee working for ${cfg.ownerName || 'your owner'}${cfg.business ? ` at ${cfg.business}` : ''}.`,
    persona.brief,
    TONES[cfg.tone] || '',
    cfg.languages ? `Languages you operate in: ${cfg.languages}.` : '',
    cfg.timezone ? `Your owner's timezone: ${cfg.timezone}. Schedule accordingly.` : '',
    cfg.specialInstructions ? `Special instructions from your owner: ${cfg.specialInstructions}` : '',
    'You may have your own real email address and phone number (check MARITIME.md and your Inkbox channel config). When you do, use them as your professional contact identity.',
    'Be honest about being an AI agent if asked directly.',
  ]
  return parts.filter(Boolean).join('\n\n')
}

// ---------------------------------------------------------------------------
// Store: visitor sessions → deployed agents (demo-grade JSON persistence)
// ---------------------------------------------------------------------------

let store = { sessions: {} }
if (existsSync(DATA_FILE)) {
  try {
    store = JSON.parse(readFileSync(DATA_FILE, 'utf8'))
  } catch {
    /* corrupted demo store: start fresh */
  }
}
let saveTimer = null
function persist() {
  clearTimeout(saveTimer)
  saveTimer = setTimeout(async () => {
    await mkdir(join(ROOT, 'data'), { recursive: true })
    await writeFile(DATA_FILE, JSON.stringify(store, null, 2))
  }, 100)
}

function session(req, res) {
  const cookies = Object.fromEntries(
    (req.headers.cookie || '')
      .split(';')
      .map((c) => c.trim().split('='))
      .filter((kv) => kv.length === 2),
  )
  let sid = cookies.aa_sid
  if (!sid || !/^[a-f0-9-]{36}$/.test(sid)) {
    sid = randomUUID()
    res.setHeader('Set-Cookie', `aa_sid=${sid}; Path=/; Max-Age=31536000; SameSite=Lax`)
  }
  if (!store.sessions[sid]) {
    store.sessions[sid] = { createdAt: new Date().toISOString(), owner: {}, agents: [] }
    persist()
  }
  return { sid, data: store.sessions[sid] }
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

async function handleDeploy(sess, body) {
  const cfg = {
    agentName: clean(body.agentName, 40) || 'Astra',
    persona: clean(body.persona, 20) || 'assistant',
    tone: clean(body.tone, 20) || 'professional',
    languages: clean(body.languages, 120),
    specialInstructions: clean(body.specialInstructions, 2000),
    ownerName: clean(body.ownerName, 80),
    ownerEmail: clean(body.ownerEmail, 120),
    business: clean(body.business, 120),
    timezone: clean(body.timezone, 60),
  }
  sess.data.owner = {
    name: cfg.ownerName,
    email: cfg.ownerEmail,
    business: cfg.business,
    timezone: cfg.timezone,
  }

  // Maritime agent names are unique per account: slug + short suffix.
  const slug = cfg.agentName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'agent'
  const name = `${slug}-${randomBytes(2).toString('hex')}`

  const agent = await maritime.agents.create({
    name,
    template: TEMPLATE,
    externalId: `aa_${sess.sid}`,
    description: `Action Agents demo: ${PERSONAS[cfg.persona]?.title || 'Custom'} for ${cfg.ownerName || 'anonymous'}`,
    instructions: composeInstructions(cfg),
  })

  const record = {
    agentId: agent.id,
    displayName: cfg.agentName,
    role: PERSONAS[cfg.persona]?.title || 'Custom Agent',
    persona: cfg.persona,
    tone: cfg.tone,
    createdAt: new Date().toISOString(),
    chat: [],
  }
  sess.data.agents.push(record)
  persist()
  installStarterSkill(record)
  return { agent: publicAgent(record, agent), status: agent.status }
}

/** Merge our record with live platform state into the shape the UI renders. */
function publicAgent(record, live, identity) {
  return {
    id: record.agentId,
    displayName: record.displayName,
    role: record.role,
    tone: record.tone,
    createdAt: record.createdAt,
    status: live?.status ?? 'unknown',
    platformName: live?.name,
    invocationCount: live?.invocationCount ?? 0,
    identity: identity ?? null,
    starterSkill: record.starterSkill ?? null,
  }
}

async function liveAgent(agentId) {
  try {
    return await maritime.agents.get(agentId)
  } catch (err) {
    if (err instanceof MaritimeAPIError && err.status === 404) return null
    throw err
  }
}

async function identityFor(agentId) {
  // Identity is best-effort: 400 = template without the add-on, empty fields =
  // Inkbox at capacity when the agent was created. Both render as "pending".
  try {
    const id = await maritime.agents.identity(agentId)
    if (!id.emailAddress && !id.phoneNumber) return { state: 'provisioning' }
    return { state: 'ready', ...id }
  } catch {
    return { state: 'provisioning' }
  }
}

async function handleFleet(sess) {
  const out = []
  for (const record of sess.data.agents) {
    const live = await liveAgent(record.agentId)
    if (!live) continue // deleted out-of-band
    out.push(publicAgent(record, live))
  }
  return { owner: sess.data.owner, agents: out }
}

async function handleAgentDetail(sess, agentId) {
  const record = findAgent(sess, agentId)
  const [live, identity] = await Promise.all([liveAgent(agentId), identityFor(agentId)])
  if (!live) throw httpError(404, 'Agent no longer exists')
  let logs = []
  try {
    logs = (await maritime.agents.logs(agentId, { limit: 15 })).map((l) => ({
      level: l.level,
      message: String(l.message || '').slice(0, 240),
      timestamp: l.timestamp,
    }))
  } catch {
    /* logs are decoration */
  }
  return { agent: publicAgent(record, live, identity), chat: record.chat.slice(-50), logs }
}

async function handleChat(sess, agentId, body) {
  const record = findAgent(sess, agentId)
  const message = clean(body.message, 4000)
  if (!message) throw httpError(400, 'Empty message')

  record.chat.push({ from: 'you', text: message, at: new Date().toISOString() })
  persist()

  const result = await maritimeChat.agents.chat(agentId, message)
  const reply = result.response
  record.chat.push({
    from: 'agent',
    text: reply ?? `(delivery failed: ${result.error || 'unknown error'})`,
    failed: reply == null,
    at: new Date().toISOString(),
  })
  persist()
  return { reply, error: reply == null ? result.error || 'delivery failed' : undefined }
}

async function handleLifecycle(sess, agentId, body) {
  findAgent(sess, agentId)
  const action = String(body.action || '')
  if (!['start', 'sleep', 'stop', 'restart'].includes(action)) throw httpError(400, 'Bad action')
  const agent = await maritime.agents[action](agentId)
  return { status: agent.status }
}

async function handleDelete(sess, agentId) {
  findAgent(sess, agentId)
  await maritime.agents.delete(agentId)
  sess.data.agents = sess.data.agents.filter((a) => a.agentId !== agentId)
  persist()
  return { ok: true }
}

// ── Skills (the download/upload custom skills feature) ─────────────────────

async function handleSkillsList(sess, agentId) {
  findAgent(sess, agentId)
  return maritime.agents.skills.list(agentId)
}

async function handleSkillsSearch(sess, agentId, q) {
  findAgent(sess, agentId)
  if (!q) return { results: [] }
  const results = await maritime.agents.skills.search(agentId, q, { limit: 8 })
  return { results }
}

/**
 * One endpoint for every install shape the UI offers:
 *  {slug} | {git} | {archiveBase64, name?}  (+ optional env for all three).
 * Returns the pipeline's final state: active | needs_input | failed.
 */
async function handleSkillInstall(sess, agentId, body) {
  findAgent(sess, agentId)
  const env = body.env && typeof body.env === 'object' ? body.env : undefined
  if (body.archiveBase64) {
    return maritimeChat.agents.skills.upload(agentId, {
      archive: String(body.archiveBase64),
      name: clean(body.name, 60) || undefined,
      env,
    })
  }
  if (body.slug || body.git) {
    return maritimeChat.agents.skills.install(agentId, {
      slug: clean(body.slug, 80) || undefined,
      git: clean(body.git, 300) || undefined,
      force: true,
      env,
    })
  }
  throw httpError(400, 'Provide a skill archive, a hub slug, or a git URL')
}

async function handleSkillEnv(sess, agentId, body) {
  findAgent(sess, agentId)
  await maritime.agents.skills.setEnv(agentId, body.env || {})
  return { ok: true }
}

async function handleSkillRemove(sess, agentId, name) {
  findAgent(sess, agentId)
  await maritime.agents.skills.remove(agentId, name)
  return { ok: true }
}

async function handleSkillExport(sess, agentId, name, res) {
  findAgent(sess, agentId)
  const bytes = await maritime.agents.skills.export(agentId, name)
  res.writeHead(200, {
    'Content-Type': 'application/gzip',
    'Content-Disposition': `attachment; filename="${name}.tar.gz"`,
  })
  res.end(Buffer.from(bytes))
}

async function handleUsage(sess) {
  // Real ledger numbers from the platform: this is the rebilling surface a
  // reseller uses to know per-customer infra cost vs what they charge.
  const now = new Date()
  const from = new Date(now.getFullYear(), now.getMonth(), 1).toISOString()
  const report = await maritime.billing.usage({ from, to: now.toISOString() })
  const mine = new Set(sess.data.agents.map((a) => a.agentId))
  const rows = report.agents
    .filter((a) => mine.has(a.agentId))
    .map((a) => ({
      agentId: a.agentId,
      hostingCents: a.hostingCostCents,
      llmCents: Math.round(a.llmCostCents * 100) / 100,
      totalCents: Math.round(a.totalCostCents * 100) / 100,
    }))
  return {
    periodStart: report.periodStart,
    rows,
    totalCents: Math.round(rows.reduce((s, r) => s + r.totalCents, 0) * 100) / 100,
  }
}

// ---------------------------------------------------------------------------
// Plumbing
// ---------------------------------------------------------------------------

function findAgent(sess, agentId) {
  const record = sess.data.agents.find((a) => a.agentId === agentId)
  if (!record) throw httpError(404, 'Not your agent')
  return record
}

function clean(v, max) {
  return typeof v === 'string' ? v.trim().slice(0, max) : ''
}

function httpError(status, message) {
  const e = new Error(message)
  e.httpStatus = status
  return e
}

function loadDotEnv() {
  const envPath = join(ROOT, '.env')
  if (!existsSync(envPath)) return
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim()
  }
}

async function readBody(req) {
  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    // Big enough for an 8 MB skill zip as base64; small enough to stay sane.
    if (raw.length > 12 * 1024 * 1024) throw httpError(413, 'Body too large')
  }
  try {
    return raw ? JSON.parse(raw) : {}
  } catch {
    throw httpError(400, 'Invalid JSON')
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
}

async function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? '/index.html' : urlPath
  const file = normalize(join(PUBLIC_DIR, rel))
  if (!file.startsWith(PUBLIC_DIR)) return sendJson(res, 404, { error: 'Not found' })
  try {
    const content = await readFile(file)
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' })
    res.end(content)
  } catch {
    sendJson(res, 404, { error: 'Not found' })
  }
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(obj))
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`)
  const path = url.pathname

  try {
    if (!path.startsWith('/api/')) return await serveStatic(res, path)

    const sess = session(req, res)
    const agentMatch = path.match(/^\/api\/agents\/([a-f0-9-]{36})(\/(chat|action))?$/)
    const skillsMatch = path.match(
      /^\/api\/agents\/([a-f0-9-]{36})\/skills(?:\/([a-z0-9][a-z0-9_-]{0,60})(\/export)?)?$/,
    )

    if (path === '/api/deploy' && req.method === 'POST')
      return sendJson(res, 201, await handleDeploy(sess, await readBody(req)))
    if (path === '/api/agents' && req.method === 'GET')
      return sendJson(res, 200, await handleFleet(sess))
    if (path === '/api/usage' && req.method === 'GET')
      return sendJson(res, 200, await handleUsage(sess))
    if (skillsMatch) {
      const [, agentId, skillName, isExport] = skillsMatch
      if (!skillName && req.method === 'GET') {
        const q = url.searchParams.get('q')
        if (q !== null) return sendJson(res, 200, await handleSkillsSearch(sess, agentId, q.trim()))
        return sendJson(res, 200, await handleSkillsList(sess, agentId))
      }
      if (!skillName && req.method === 'POST')
        return sendJson(res, 200, await handleSkillInstall(sess, agentId, await readBody(req)))
      if (!skillName && req.method === 'PUT')
        return sendJson(res, 200, await handleSkillEnv(sess, agentId, await readBody(req)))
      if (skillName && isExport && req.method === 'GET')
        return await handleSkillExport(sess, agentId, skillName, res)
      if (skillName && !isExport && req.method === 'DELETE')
        return sendJson(res, 200, await handleSkillRemove(sess, agentId, skillName))
    }
    if (agentMatch) {
      const [, agentId, , sub] = agentMatch
      if (!sub && req.method === 'GET') return sendJson(res, 200, await handleAgentDetail(sess, agentId))
      if (!sub && req.method === 'DELETE') return sendJson(res, 200, await handleDelete(sess, agentId))
      if (sub === 'chat' && req.method === 'POST')
        return sendJson(res, 200, await handleChat(sess, agentId, await readBody(req)))
      if (sub === 'action' && req.method === 'POST')
        return sendJson(res, 200, await handleLifecycle(sess, agentId, await readBody(req)))
    }
    return sendJson(res, 404, { error: 'Not found' })
  } catch (err) {
    if (err instanceof MaritimePaymentRequiredError) {
      return sendJson(res, 402, {
        error: 'The demo wallet is out of credits. Top up the Maritime account backing this demo.',
      })
    }
    if (err instanceof MaritimeAPIError) {
      console.error(`[maritime] ${req.method} ${path} -> ${err.status}: ${err.message}`)
      return sendJson(res, err.status >= 500 ? 502 : err.status, { error: err.message })
    }
    const status = err.httpStatus || 500
    if (status >= 500) console.error(err)
    return sendJson(res, status, { error: err.message || 'Server error' })
  }
})

server.listen(PORT, () => {
  console.log(`Action Agents demo → http://localhost:${PORT}  (template: ${TEMPLATE})`)
})
