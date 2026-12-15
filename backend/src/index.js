import { installLeadEngagement } from './leadEngagement.js'
import { createServiceM8Router } from './servicem8Routes.js'
import { installSalesPlatform } from './salesPlatform.js'
import { installLeadWelcome } from './leadWelcome.js'
import { installClaudeMcp } from './claudeMcp.js'
import { installConversations } from './conversationsRoutes.js'
import { installEmailSync } from './emailSync.js'
import { installMarketingRoutes } from './marketingRoutes.js'
import { installJobWork } from './jobWork.js'
import { installPostJobChecklist } from './postJobChecklist.js'
import { installJobCalendar } from './jobCalendar.js'
import { installExtensionTransfers } from './extensionTransfers.js'
import { createPricingLearningRouter } from './pricingLearning.js'
import { installAiAutomation } from './aiRoutes.js'
import dotenv from 'dotenv'
dotenv.config()

import crypto from 'node:crypto'
import express from 'express'
import cors from 'cors'
import { createClient } from '@supabase/supabase-js'
import { createFileStorage } from './storage/file.js'
import { createSupabaseStorage } from './storage/supabase.js'
import { encryptToken, decryptToken } from './crypto.js'
import { validateLeadPayload } from './leadValidation.js'
import { handleWixLead } from './wixLeads.js'
import { fetchMetaObject } from './metaGraph.js'
import { ingestMetaWebhook } from './metaLeads.js'
import { decodeMetaCredentials, decryptMetaCredentials } from './metaCredentials.js'
import { installLeadConnections, installWixBodyParser } from './leadConnections.js'
import { createMetaLeadSync } from './metaLeadSync.js'
import * as gmail from './providers/gmail.js'
import * as googleCalendar from './providers/googleCalendar.js'
import { fetchIcs } from './ical.js'
import { sendNotification, isConfigured as isOneSignalConfigured } from './services/notifications.js'

const PORT = Number(process.env.PORT || 3001)
const STORAGE = (process.env.STORAGE || 'file').toLowerCase()

if (STORAGE === 'supabase') {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    console.error(
      '❌ Supabase storage selected but SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is missing.'
    )
    process.exit(1)
  }

  console.log('✅ Supabase storage configured')
}

// Needed regardless of STORAGE mode — /api/leads/pending verifies the CRM's
// real Supabase session to derive the caller's own business_id server-side,
// rather than trusting a client-supplied value.
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
  console.error(
    '❌ SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are required (used to verify CRM sessions for lead polling, regardless of STORAGE mode).'
  )
  process.exit(1)
}
const authClient = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } }
)

// Secret used to HMAC-sign the OAuth `state` param (see signState/verifyState
// below) so it can't be tampered with in transit through the user's browser.
// Falls back to SUPABASE_SERVICE_ROLE_KEY — already required and validated
// above — so this works out of the box without a new required env var;
// set OAUTH_STATE_SECRET explicitly on Render for a cleaner separation of
// secrets. (This used to be named SYNC_KEY, reusing the old shared-API-key
// variable from a since-removed route — that declaration was deleted when
// that route was removed, but signState/verifyState kept referencing the
// bare `SYNC_KEY` identifier, which had gone undeclared. That's a
// ReferenceError on every single call, i.e. every "Connect Google"/"Connect
// Gmail" click — see the OAuth start routes' try/catch for how that used to
// surface as a generic, misleading "check your internet" error.)
const OAUTH_STATE_SECRET = process.env.OAUTH_STATE_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY
if (!process.env.OAUTH_STATE_SECRET) console.warn('[OAuth] OAUTH_STATE_SECRET is unset; using the service-role key fallback. Set a dedicated secret.')

async function resolveBusiness(accessToken) {
  const { data: userData, error: userErr } = await authClient.auth.getUser(accessToken)
  if (userErr || !userData?.user) return null

  const { data: profile, error: profileErr } = await authClient
    .from('users')
    .select('business_id,role')
    .eq('id', userData.user.id)
    .maybeSingle()

  if (profileErr || typeof profile?.business_id !== 'string' || !profile.business_id.trim() || !['owner','manager','technician'].includes(profile.role)) return null
  return { businessId: profile.business_id, userId: userData.user.id, role: profile.role }
}

const storage =
  STORAGE === 'supabase'
    ? createSupabaseStorage(
        process.env.SUPABASE_URL,
        process.env.SUPABASE_SERVICE_ROLE_KEY
      )
    : createFileStorage(process.env.DATA_DIR || './data')


const app = express()
const metaLeadSync=createMetaLeadSync({db:authClient,addLead:payload=>storage.addLead(payload),
 notify:({businessId,name})=>sendNotification(authClient,{business_id:businessId,type:'new_lead',
 title:'New Meta lead received',message:name+' submitted a lead ad on Facebook/Instagram',url:'/index.html?open=leads'})});

app.set('trust proxy', 1) // needed for req.ip to reflect the real client (behind Render's proxy), not the proxy itself
const frontendOrigin = new URL(process.env.FRONTEND_URL || 'https://turnkeycrm.net').origin
const publicCors = cors()
const privateCors = cors({ credentials: true, origin(origin, callback) {
  const allowed = !origin || origin === frontendOrigin ||
    /^chrome-extension:\/\/[a-z]{32}$/.test(origin) || /^http:\/\/localhost:\d+$/.test(origin)
  callback(null, allowed)
} })
app.use((req, res, next) => {
  const publicRoute = /^\/api\/leads(?:\/|$)/.test(req.path) ||
    req.path.startsWith('/api/notifications/quote-') || req.path === '/api/payments/webhook' ||
    /^\/api\/servicem8\/webhook(?:\/|$)/.test(req.path)
  return (publicRoute ? publicCors : privateCors)(req, res, next)
})
// Parse Wix before the general upload parser so public form submissions are bounded.
installWixBodyParser(app)
app.use('/api/sales',express.json({limit:'256kb'}))
app.use('/api/claude/mcp',express.json({limit:'64kb'}))
app.use('/api/servicem8/webhook', express.json({limit:'256kb',verify:(req,res,buf)=>{req.rawBody=buf}}), express.urlencoded({extended:false,limit:'256kb'}))
// `verify` captures the exact raw request bytes into req.rawBody alongside
// the normal parsed req.body — needed for the Stripe webhook below, which
// must verify its signature against the untouched raw payload, not a
// re-serialized copy of the parsed JSON (Stripe's HMAC won't match a
// re-stringified body, even if the content is logically identical). Capturing
// it here avoids the usual express.raw()-before-express.json() route-order
// dance for one route — every other route just ignores req.rawBody.
const rawBody = (req, res, buf) => { req.rawBody = buf }
const uploadJson = express.json({ limit: '25mb', verify: rawBody })
// Exact POST paths only: other lead/email endpoints retain the global bound.
app.post('/api/leads', uploadJson)
app.post('/api/email/send', uploadJson)
app.use(express.json({ limit: '1mb', verify: rawBody }))

// Lightweight in-memory rate limiter for the one truly public write route
// (POST /api/leads — no auth by design, since a customer submitting a quote
// has no Supabase session yet). Single-process/in-memory is fine for this
// app's actual deployment shape (one Render instance); it resets on restart
// and won't share state across horizontally-scaled instances, which is an
// acceptable, documented limitation rather than a full distributed limiter.
function rateLimit({ windowMs, max, key = req => req.ip || 'unknown' }) {
  const hits = new Map() // ip -> [timestamps]
  return (req, res, next) => {
    const now = Date.now()
    const ip = key(req)
    const timestamps = (hits.get(ip) || []).filter((t) => now - t < windowMs)
    if (timestamps.length >= max) {
      return res.status(429).json({ error: 'Too many requests — please try again shortly' })
    }
    timestamps.push(now)
    hits.set(ip, timestamps)
    if (hits.size > 5000) { // simple unbounded-growth guard — drop the oldest-looking entries
      for (const [k, v] of hits) { if (!v.length || now - v[v.length - 1] > windowMs) hits.delete(k) }
    }
    next()
  }
}
const leadsRateLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 12 })
// Higher ceiling than leads — a single quote page visit fires at most one
// quote-viewed and one quote-responded call, but many customers can share
// an office/mobile-carrier NAT IP visiting different quotes in the same window.
const notifyRateLimit = rateLimit({ windowMs: 10 * 60 * 1000, max: 40 })


async function requireBusiness(req, res, next) {
  const auth = req.get('Authorization') || ''
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null

  if (!token) {
    return res.status(401).json({ error: 'Missing Authorization bearer token' })
  }

  let resolved
  try {
    resolved = await resolveBusiness(token)
  } catch {
    // Express 4 does not forward rejected async middleware promises. Fail
    // closed without exposing auth-service errors or credentials to callers.
    return res.status(503).json({ error: 'Could not validate session' })
  }

  if (!resolved) {
    return res.status(401).json({ error: 'Invalid session' })
  }

  req.businessId = resolved.businessId
  req.userId = resolved.userId
  req.businessRole = resolved.role
  // Every private company API uses this gate, including mounted routers.
  // Inspect the original path so a router mount cannot widen the allowlist.
  const privatePath = String(req.originalUrl || req.url || '').split('?')[0]
  if (resolved.role === 'technician' && !privatePath.startsWith('/api/job-work/')) {
    return res.status(403).json({ error: 'This account can access employee job-work tools only' })
  }
  next()
}


// Deep checks use the caller's tenant; plain health remains unauthenticated.
app.get('/api/health', (req, res, next) => req.query.deep === '1' ? requireBusiness(req, res, next) : next(), async (req, res) => {
  if (req.query.deep !== '1') return res.json({ ok: true, storage: STORAGE, timestamp: new Date().toISOString() })
  async function check(run) {
    const controller = new AbortController()
    let timer
    try {
      return !!(await Promise.race([
        Promise.resolve().then(() => run(controller.signal)),
        new Promise(resolve => { timer = setTimeout(() => { controller.abort(); resolve(false) }, 3000) })
      ]))
    } catch { return false } finally { clearTimeout(timer) }
  }
  const [supabase, gmailReady, calendar, meta, stripe] = await Promise.all([
    check(async signal => {
      const { data, error } = await authClient.from('businesses').select('id').eq('id', req.businessId).abortSignal(signal).maybeSingle()
      return !error && !!data
    }),
    check(() => gmail.isConfigured() && !!process.env.EMAIL_TOKEN_KEY),
    check(() => googleCalendar.isConfigured() && !!process.env.EMAIL_TOKEN_KEY),
    check(() => isMetaConfigured()),
    check(() => isStripeConfigured())
  ])
  res.set('Cache-Control', 'no-store').json({ supabase, gmail: gmailReady, calendar, meta, stripe })
})
// The old whole-app /api/state (GET/POST) has been removed — it stored one
// unscoped row keyed by a single shared SYNC_KEY, with no business_id at
// all, so any business's key could overwrite every other business's entire
// dataset in one shot. It was already unreachable from the CRM UI (nothing
// sets a sync key from Connections any more); real sync goes through the
// per-business Supabase tables under RLS instead.


app.post('/api/leads', leadsRateLimit, async (req, res) => {
  try {
    const payload = req.body

    if (!payload || !payload.customer) {
      return res.status(400).json({
        error: 'Invalid lead payload'
      })
    }

    if (!payload.business_id || typeof payload.business_id !== 'string') {
      return res.status(400).json({
        error: 'Missing business_id — check the booking page\'s ?biz= link'
      })
    }

    const validationError = validateLeadPayload(payload)
    if (validationError) {
      return res.status(400).json({ error: validationError })
    }

    const lead = await storage.addLead(payload)

    // Server-side, unlike the existing notifyOwner('new_lead',...) email
    // alert (index.html) which only fires while a CRM tab is open polling
    // /api/leads/pending — this fires the instant the booking form is
    // submitted, reaching the owner's phone even with TurnKey closed.
    // Fire-and-forget: a push failure must never fail the lead submission
    // itself (sendNotification already never throws, but the lead response
    // below doesn't wait on it either way).
    //
    // Message includes the service(s) requested and address where available
    // — requestedServices/windowsRequested/customer.address are all fields
    // booking.html's buildPayload() already sends (see its own comments),
    // not new payload shape here. Kept short (push notifications truncate),
    // so only the first requested service is named plus a "+N more" count
    // rather than listing everything.
    {
      const services = Array.isArray(payload.requestedServices) ? payload.requestedServices : []
      let serviceText = services.length
        ? services[0] + (services.length > 1 ? ' +' + (services.length - 1) + ' more' : '')
        : (payload.windowsRequested ? 'windows quote' : null)
      if (!serviceText && payload.windowsRequested) serviceText = 'windows quote'
      else if (serviceText && payload.windowsRequested && services.length) serviceText += ' + windows'
      const parts = [payload.customer.name || 'A customer']
      if (serviceText) parts.push('requested ' + serviceText)
      if (payload.customer.address) parts.push('at ' + payload.customer.address)
      sendNotification(authClient, {
        business_id: payload.business_id,
        type: 'new_lead',
        title: 'New quote request',
        message: parts.join(' — '),
        url: '/index.html?open=pipeline'
      }).catch((err) => console.error('new_lead notification failed', err))
    }

    res.status(201).json({
      ok: true,
      id: lead.id
    })

  } catch (err) {
    console.error('POST /api/leads', err)

    res.status(500).json({
      error: 'Failed to save lead'
    })
  }
})

/* =====================================================================
   PUSH NOTIFICATIONS (OneSignal) — one authenticated trigger for events
   that originate from a signed-in CRM action (job booked, quote marked
   won/accepted by staff, payment recorded manually), plus two
   unauthenticated-but-token-scoped triggers for events that originate from
   the public quote page (quote.html has no Supabase session). The actual
   OneSignal REST call and the in-app notification-history log both live in
   services/notifications.js — every route below just resolves the right
   business_id/title/message and calls the same sendNotification().
   ===================================================================== */

// Generic trigger for any CRM-originated event. The frontend already knows
// which of the 6 event types just happened and what the message should say
// (same string-building logic notifyOwner()'s email path already has) — this
// just needs req.businessId (from the caller's own session, never trusted
// from the request body) to resolve subscriptions and to scope the
// in-app-history row correctly.
app.post('/api/notifications/send', requireBusiness, async (req, res) => {
  const { type, title, message, url, user_id } = req.body || {}
  if (!title || !message) return res.status(400).json({ error: 'title and message are required' })
  try {
    // user_id (job_assigned) is taken from the request body, but it can
    // never target another business's staff member — sendNotification's
    // subscription lookup ANDs business_id (req.businessId, from the
    // caller's own verified session, never trusted from the body) with
    // user_id, and a foreign user's subscription is never tagged with this
    // caller's business_id, so at worst a wrong/foreign id just matches zero
    // devices rather than reaching someone outside the caller's business.
    const result = await sendNotification(authClient, { business_id: req.businessId, type, title, message, url, user_id: user_id || undefined })
    res.json(result)
  } catch (err) {
    console.error('POST /api/notifications/send', err)
    res.status(500).json({ error: 'Could not send notification' })
  }
})

// Called once by quote.html right after it successfully loads a quote via
// get_public_quote (that RPC stays a pure read, as documented in
// schema-public-quote.sql — this route does the one-time write instead).
// Looked up by the same unguessable public_token as the RPC, never by id —
// a client can't cause a push for a quote it doesn't hold the link to.
app.post('/api/notifications/quote-viewed', notifyRateLimit, async (req, res) => {
  const token = req.body?.token
  if (!token) return res.status(400).json({ error: 'Missing token' })
  try {
    const { data: quote, error: qErr } = await authClient
      .from('quotes').select('id, business_id, lead_id, viewed_at').eq('public_token', token).maybeSingle()
    if (qErr) throw qErr
    if (!quote) return res.status(404).json({ error: 'Quote not found' })
    if (quote.viewed_at) return res.json({ ok: true, alreadyViewed: true }) // one push per quote, not one per reload

    await authClient.from('quotes').update({ viewed_at: new Date().toISOString() }).eq('id', quote.id)
    const { data: customer } = await authClient.from('customers').select('name').eq('id', quote.lead_id).maybeSingle()
    await authClient.from('activity_log').insert({
      business_id: quote.business_id, customer_id: quote.lead_id, type: 'quote_viewed',
      summary: (customer?.name || 'A customer') + ' viewed their quote online.'
    })
    const result = await sendNotification(authClient, {
      business_id: quote.business_id, type: 'quote_viewed',
      title: 'Quote viewed',
      message: (customer?.name || 'A customer') + ' viewed your quote',
      url: '/index.html?open=pipeline'
    })
    res.json(result)
  } catch (err) {
    console.error('POST /api/notifications/quote-viewed', err)
    res.status(500).json({ error: 'Could not record quote view' })
  }
})

// Called by quote.html right after respond_to_public_quote('accept'/'decline')
// succeeds — that RPC already did the real state change (quotes.status,
// jobs.status, the activity_log row); this just fires the push, re-deriving
// the customer/amount from the DB by token rather than trusting whatever
// the client claims, so a tampered request can't fabricate a notification
// about a different business.
app.post('/api/notifications/quote-responded', notifyRateLimit, async (req, res) => {
  const { token, action, message } = req.body || {}
  // accept/decline/question all push now — the RPC (respond_to_public_quote)
  // already writes the real state change and activity_log row for each;
  // this only ever fires the notification on top, re-deriving the
  // customer/business from the DB by token rather than trusting the
  // request body, so a tampered request can't fabricate a notification for
  // a different business.
  if (!token || (action !== 'accept' && action !== 'decline' && action !== 'question')) {
    return res.json({ ok: true, skipped: 'not_a_notifiable_action' })
  }
  try {
    const { data: quote, error: qErr } = await authClient
      .from('quotes').select('id, business_id, lead_id').eq('public_token', token).maybeSingle()
    if (qErr) throw qErr
    if (!quote) return res.status(404).json({ error: 'Quote not found' })
    const { data: customer } = await authClient.from('customers').select('name').eq('id', quote.lead_id).maybeSingle()
    const name = customer?.name || 'A customer'
    let result
    if (action === 'accept') {
      result = await sendNotification(authClient, {
        business_id: quote.business_id, type: 'quote_accepted',
        title: 'Quote approved',
        message: name + ' approved your quote',
        url: '/index.html?open=pipeline'
      })
    } else if (action === 'decline') {
      result = await sendNotification(authClient, {
        business_id: quote.business_id, type: 'quote_declined',
        title: 'Quote declined',
        message: name + ' declined your quote',
        url: '/index.html?open=pipeline'
      })
    } else {
      // question — genuine customer-activity event (Phase 7): a message
      // typed on the public quote page with no other alert path today, so
      // without this an operator would only find out by happening to open
      // the customer's profile and noticing the activity_log entry.
      const trimmed = typeof message === 'string' ? message.trim().slice(0, 200) : ''
      result = await sendNotification(authClient, {
        business_id: quote.business_id, type: 'customer_question',
        title: 'Customer asked a question',
        message: name + (trimmed ? ': "' + trimmed + '"' : ' asked a question about their quote'),
        url: '/index.html?open=pipeline'
      })
    }
    res.json(result)
  } catch (err) {
    console.error('POST /api/notifications/quote-responded', err)
    res.status(500).json({ error: 'Could not send notification' })
  }
})

app.get('/api/leads/pending', requireBusiness, async (req, res) => {
  try {
    const leads = await storage.getPendingLeads(req.businessId)

    res.json({
      leads: leads.map((l) => ({
        id: l.id,
        payload: l.payload
      }))
    })

  } catch (err) {
    console.error('GET /api/leads/pending', err)

    res.status(500).json({
      error: 'Failed to load leads'
    })
  }
})


app.post('/api/leads/ack', requireBusiness, async (req, res) => {
  try {
    const ids = req.body?.ids ?? []

    const result = await storage.ackLeads(req.businessId, ids)

    res.json(result)

  } catch (err) {
    console.error('POST /api/leads/ack', err)

    res.status(500).json({
      error: 'Failed to ack leads'
    })
  }
})


/* =====================================================================
   EXTERNAL LEAD SOURCES — Wix (shared-secret webhook) and Meta Lead Ads
   (Graph API, Page-token based). Both map an incoming event to a
   business_id via lead_sources (schema-lead-webhooks.sql) and then call
   storage.addLead() exactly like POST /api/leads above — the CRM frontend
   needs no changes to pick these up, it already polls
   GET /api/leads/pending and ingests via ingestQuoteRequest(), and already
   reads payload.customer.source for the Sales dashboard's source
   breakdown.

   Wix — no OAuth. A per-business random token is generated in Connections
   (POST /api/connections/wix/connect) and pasted into a Wix Automation
   ("When a form is submitted → Send a webhook"). Only the token's SHA-256
   hash is ever stored — the raw token is returned once, at generation
   time, the same way most API-key UIs work, so there's nothing to decrypt
   or leak later.

   Meta — requires a Meta App (Webhooks + Marketing API), a user or System
   User token with the required lead permissions, and access to the Page.
   Connections accepts the Page ID and one token; the backend validates it,
   exchanges eligible short-lived user tokens, and derives the Page token.
   Meta's webhook sends only a lightweight ping; lead data is fetched through
   the Graph API using the stored credentials.
   ===================================================================== */
const META_APP_SECRET = process.env.META_APP_SECRET || ''
const META_VERIFY_TOKEN = process.env.META_VERIFY_TOKEN || ''
const isMetaConfigured = () => !!(META_APP_SECRET && META_VERIFY_TOKEN)

// Field mapping, token hashing, validation and business-lookup wiring all
// live in wixLeads.js as a plain, dependency-injected function — see that
// file's handleWixLead() for the actual decision logic and wixLeads.test.js
// for its test coverage. This route is a thin adapter: give it how to look
// a hashed token up and how to persist a lead, read back the result.
app.post('/api/leads/wix/:token', leadsRateLimit, async (req, res) => {
  const result = await handleWixLead({
    token: req.params.token,
    body: req.body,
    lookupSource: async (hash) => {
      const { data, error } = await authClient
        .from('lead_sources').select('business_id').eq('provider', 'wix').eq('external_id', hash).maybeSingle()
      if (error) throw error
      return data
    },
    addLead: (payload) => storage.addLead(payload)
  })
  if (result.cause) console.error('POST /api/leads/wix/:token', result.cause)
  // A 400 here is almost always a real Wix Automation's field names not
  // matching mapWixPayload's expected list (there's no single fixed Wix
  // schema — see wixLeads.js's own comment on this) — without logging the
  // actual keys sent, a validation failure is undiagnosable from Render's
  // logs alone. Logs top-level key names only, never values (no PII in
  // the log), which is enough to see e.g. "Full Name" / "Email Address"
  // arriving instead of the expected "name" / "email".
  if (result.status === 400) {
    console.warn('[Wix webhook] 400:', result.body?.error, '— payload keys received:', Object.keys(req.body || {}), req.body?.data ? 'data keys: ' + Object.keys(req.body.data) : '', req.body?.contact ? 'contact keys: ' + Object.keys(req.body.contact) : '')
  }
  if (result.status === 200 && !result.deduped) {
    sendNotification(authClient, {
      business_id: result.businessId, type: 'new_lead',
      title: 'New Wix lead received',
      message: (result.customerName || 'A customer') + ' submitted a form on your Wix site',
      url: '/index.html?open=pipeline'
    }).catch((err) => console.error('new_lead (wix) notification failed', err))
  }
  res.status(result.status).json(result.body)
})

// Meta calls this once (and whenever the webhook config is re-verified) to
// confirm this endpoint is genuinely controlled by whoever set up the
// subscription, before it will send any real events — echo the challenge
// back only if the verify token matches what's configured on the server.
app.get('/api/leads/meta', (req, res) => {
  const mode = req.query['hub.mode']
  const token = req.query['hub.verify_token']
  const challenge = req.query['hub.challenge']
  if (META_VERIFY_TOKEN && mode === 'subscribe' && token === META_VERIFY_TOKEN) {
    return res.status(200).send(challenge)
  }
  res.sendStatus(403)
})

// Meta calls this directly (no CRM session), verified by its signature.
// Finish the Graph fetch and durable insert before acknowledging. If a batch
// partially succeeds, the lead table's unique key makes Meta's retry safe.
app.post('/api/leads/meta', async (req, res) => {
  try {
    if (!isMetaConfigured()) return res.status(503).json({ error: 'Meta lead delivery is not configured' })
    const result = await ingestMetaWebhook({
      body: req.body,
      rawBody: req.rawBody,
      signature: req.get('x-hub-signature-256'),
      appSecret: META_APP_SECRET,
      lookupPage: async (pageId) => {
        const { data, error } = await authClient
          .from('lead_sources').select('business_id, token_enc').eq('provider', 'meta').eq('external_id', pageId).maybeSingle()
        if (error) throw error
        if (!data) return null
        return { business_id: data.business_id, pageToken: decryptMetaCredentials(data.token_enc, decryptToken).pageToken }
      },
      fetchLead: async (leadgenId, pageToken) => {
        const graphRes = await fetchMetaObject(leadgenId, { token: pageToken, fields: 'id,created_time,field_data,form_id,ad_id' })
        if (!graphRes.ok) throw Object.assign(new Error('Meta Graph API lead fetch failed'), { status: 503 })
        return graphRes.json()
      },
      addLead: (payload) => storage.addLead(payload),
      onNewLead: ({ businessId, name }) => sendNotification(authClient, {
        business_id: businessId, type: 'new_lead',
        title: 'New Meta lead received',
        message: name + ' submitted a lead ad on Facebook/Instagram',
        url: '/index.html?open=pipeline'
      }).catch((err) => console.error('new_lead (meta) notification failed', err))
    })
    res.status(200).json(result)
  } catch (err) {
    const status = [400, 401].includes(err.status) ? err.status : 503
    console.error('[Meta leads] delivery failed:', err.name || 'Error', status)
    res.status(status).json({ error: status === 401 ? 'Invalid Meta webhook signature' : status === 400 ? err.message : 'Meta lead delivery failed; retry the webhook' })
  }
})

/* ----- Connections management (requireBusiness-gated — these configure
   the mapping above, distinct from the public webhook routes themselves) ----- */

installLeadConnections(app,{db:authClient,requireBusiness,addLead:payload=>storage.addLead(payload),
 getMetaAutoStatus:async businessId=>({enabled:STORAGE==='supabase',...await metaLeadSync.status(businessId)})})


/* =====================================================================
   EMAIL — OAuth-connected mailboxes (Gmail now; Microsoft 365 later using
   the same shape). Every route here is requireBusiness-gated (Supabase
   session), never the shared SYNC_KEY — email is per-staff-member and must
   stay strictly multi-tenant. The one exception is the OAuth callback,
   which Google redirects the browser to directly (no Authorization header
   available), so it trusts a signed `state` param instead — see
   signState()/verifyState() below.

   PROVIDER CONTRACT (backend/src/providers/*.js): isConfigured(),
   getAuthUrl(redirectUri, state), exchangeCode(code, redirectUri),
   refreshAccessToken(refreshToken), listMessageIds(token, {afterUnix}),
   getMessage(token, id), sendMessage(token, {...}). Adding Microsoft 365
   later means writing providers/microsoft.js to this same contract and
   adding one line to PROVIDERS below — nothing else in this file changes.
   ===================================================================== */
const PROVIDERS = { gmail }

// Signs {businessId, userId, provider, nonce} with OAUTH_STATE_SECRET so a
// tampered state param is rejected — state travels through the user's own
// browser during the OAuth redirect, so it must be tamper-evident, not just
// opaque.
function signState(payload) {
  const b64 = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const sig = crypto.createHmac('sha256', OAUTH_STATE_SECRET).update(b64).digest('base64url')
  return `${b64}.${sig}`
}
function verifyState(state) {
  const [b64, sig] = String(state || '').split('.')
  if (!b64 || !sig) return null
  const expected = crypto.createHmac('sha256', OAUTH_STATE_SECRET).update(b64).digest('base64url')
  const a = Buffer.from(sig), b = Buffer.from(expected)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null
  try { return JSON.parse(Buffer.from(b64, 'base64url').toString('utf8')) } catch { return null }
}
function escLike(s) { return String(s || '').replace(/[%_\\]/g, '\\$&') }

async function getValidAccessToken(businessId, userId, providerName) {
  const provider = PROVIDERS[providerName]
  const { data: acct, error } = await authClient.from('email_accounts').select('*')
    .eq('business_id', businessId).eq('user_id', userId).eq('provider', providerName).maybeSingle()
  if (error || !acct || acct.status === 'needs_reconnect') return null
  let accessToken = decryptToken(acct.access_token_enc)
  if (Date.now() > new Date(acct.token_expiry).getTime() - 60000) {
    let refreshed
    try {
      refreshed = await provider.refreshAccessToken(decryptToken(acct.refresh_token_enc))
    } catch (err) {
      if (err.status === 401 || /\binvalid_grant\b/.test(err.message || '')) {
        const { error } = await authClient.from('email_accounts').update({ status: 'needs_reconnect', updated_at: new Date().toISOString() })
          .eq('id', acct.id).eq('business_id', businessId).eq('user_id', userId)
        if (error) throw error
        return null
      }
      throw err
    }
    accessToken = refreshed.access_token
    await authClient.from('email_accounts').update({
      access_token_enc: encryptToken(accessToken),
      token_expiry: new Date(Date.now() + (refreshed.expires_in || 3600) * 1000).toISOString(),
      updated_at: new Date().toISOString()
    }).eq('id', acct.id)
    console.log('[OAuth] access token refreshed', { provider: providerName, businessId, userId })
  }
  return { accessToken, account: acct }
}

app.get('/api/email/oauth/start', requireBusiness, (req, res) => {
  // Every code path below MUST end in a JSON response — an uncaught throw
  // here falls through to Express's default HTML error page, which the
  // frontend's `await res.json()` can't parse, throwing its own SyntaxError
  // and landing in a generic "check your internet" message that has nothing
  // to do with the real (server-side) failure. This is exactly how the
  // undeclared-SYNC_KEY bug above used to surface — wrapping in try/catch
  // and always returning JSON means any FUTURE bug here fails loudly and
  // specifically instead of the same way.
  try {
    const providerName = req.query.provider === 'microsoft' ? 'microsoft' : 'gmail'
    const provider = PROVIDERS[providerName]
    console.log('[OAuth] started', { provider: providerName, businessId: req.businessId, userId: req.userId })
    if (!provider || !provider.isConfigured()) {
      console.warn('[OAuth] start rejected — provider not configured', { provider: providerName })
      return res.status(503).json({ error: providerName + ' is not configured on this server yet' })
    }
    // The frontend's own origin travels inside the signed state (rather than a
    // fixed TURNKEY_FRONTEND_URL env var) so this works correctly regardless of
    // which domain the CRM is served from — and can't be tampered with in transit.
    const origin = String(req.query.origin || '').slice(0, 200)
    if (!/^https?:\/\/[a-zA-Z0-9.-]+(:\d+)?$/.test(origin)) {
      console.warn('[OAuth] start rejected — missing/invalid origin', { origin })
      return res.status(400).json({ error: 'Missing or invalid origin' })
    }
    const redirectUri = `https://${req.get('host')}/api/email/oauth/callback/${providerName}`
    const state = signState({ businessId: req.businessId, userId: req.userId, provider: providerName, origin, nonce: crypto.randomUUID() })
    // Logged once per connection attempt, at info level, specifically so a
    // "redirect_uri_mismatch" error on Google's side (the single most common
    // real-world cause of "nothing happens after I approve" — Google shows
    // ITS OWN error page and never gets back to TurnKey at all) can be
    // diagnosed by literally comparing this logged value against Google
    // Cloud Console's Authorized redirect URIs list, byte for byte.
    console.log('[OAuth] auth URL built', { provider: providerName, redirectUri, origin })
    res.json({ url: provider.getAuthUrl(redirectUri, state) })
  } catch (err) {
    console.error('[OAuth] start FAILED', { provider: req.query.provider, businessId: req.businessId, error: err.message, stack: err.stack })
    res.status(500).json({ error: 'Could not start the connection: ' + err.message })
  }
})

app.get('/api/email/oauth/callback/:provider', async (req, res) => {
  const providerName = req.params.provider
  console.log('[OAuth] callback received', { provider: providerName, hasCode: !!req.query.code, hasError: !!req.query.error, hasState: !!req.query.state })
  const claims = verifyState(req.query.state)
  // Falls back to a bare relative path (resolves against THIS backend host,
  // not the frontend) rather than the previous `(claims?.origin||'/') +
  // '/index.html...'`, which — when claims is null — built '//index.html...'.
  // A URL starting with // is parsed by browsers as protocol-relative,
  // i.e. "index.html" gets treated as a HOSTNAME, so the redirect silently
  // failed to a broken address instead of ever reaching TurnKey — this is a
  // real, if rare, way "nothing happens" could occur even after a fully
  // successful token exchange. The relative-path fallback below still isn't
  // the actual frontend, but it fails as a clean 404 instead of a bogus
  // hostname, and it's logged so a business hitting this edge case is
  // actually diagnosable.
  const bounce = (status, msg) => {
    const path = `/index.html?email_connect=${status}` + (msg ? `&msg=${encodeURIComponent(msg)}` : '')
    if (!claims?.origin) console.warn('[OAuth] callback bouncing with NO known origin (state missing/invalid) — redirecting to a relative path, which will 404 on this backend rather than reach the frontend', { provider: providerName, status })
    res.redirect((claims?.origin || '') + path)
  }

  if (req.query.error) { console.warn('[OAuth] Google returned an error', { provider: providerName, error: req.query.error }); return bounce('error', String(req.query.error)) }
  if (!claims) { console.warn('[OAuth] state verification FAILED — missing, tampered, or signed with a different OAUTH_STATE_SECRET', { provider: providerName }); return bounce('error', 'That connection request expired or was invalid — please try again') }
  console.log('[OAuth] state verified', { provider: providerName, businessId: claims.businessId, userId: claims.userId })
  if (!req.query.code) { console.warn('[OAuth] no authorization code in callback', { provider: providerName }); return bounce('error', 'Google did not return an authorization code') }
  console.log('[OAuth] authorization code received', { provider: providerName })
  const provider = PROVIDERS[providerName]
  if (!provider || !provider.isConfigured()) { console.warn('[OAuth] callback rejected — provider not configured', { provider: providerName }); return bounce('error', providerName + ' is not configured') }

  try {
    const redirectUri = `https://${req.get('host')}/api/email/oauth/callback/${providerName}`
    const tok = await provider.exchangeCode(req.query.code, redirectUri)
    console.log('[OAuth] token exchange successful', { provider: providerName, email: tok.email, hasRefreshToken: !!tok.refresh_token, scope: tok.scope })
    // Google only returns a refresh_token on the FIRST consent for a given
    // account/scope combination — a reconnect after already-granted access
    // can come back with none, which would silently overwrite a working
    // refresh_token with an empty one on upsert. Re-use the existing stored
    // one in that case instead of clobbering it.
    let refreshTokenEnc
    if (tok.refresh_token) {
      refreshTokenEnc = encryptToken(tok.refresh_token)
    } else {
      console.warn('[OAuth] no refresh_token in this response (Google omits it on repeat consent) — keeping the previously stored one', { provider: providerName })
      const { data: existing } = await authClient.from('email_accounts').select('refresh_token_enc')
        .eq('business_id', claims.businessId).eq('user_id', claims.userId).eq('provider', providerName).maybeSingle()
      if (!existing?.refresh_token_enc) { console.error('[OAuth] no refresh_token from Google AND none stored previously — cannot complete connection', { provider: providerName }); return bounce('error', 'Google did not grant offline access — try disconnecting any existing TurnKey access at myaccount.google.com/permissions, then reconnect') }
      refreshTokenEnc = existing.refresh_token_enc
    }
    const { error } = await authClient.from('email_accounts').upsert({
      business_id: claims.businessId, user_id: claims.userId, provider: providerName,
      email_address: tok.email, status: 'ok',
      access_token_enc: encryptToken(tok.access_token),
      refresh_token_enc: refreshTokenEnc,
      token_expiry: new Date(Date.now() + (tok.expires_in || 3600) * 1000).toISOString(),
      scope: tok.scope,
      updated_at: new Date().toISOString()
    }, { onConflict: 'business_id,user_id,provider' })
    if (error) throw error
    console.log('[OAuth] database save successful', { provider: providerName, businessId: claims.businessId, userId: claims.userId, email: tok.email })
    console.log('[OAuth] account connected', { provider: providerName, email: tok.email })
    bounce('success')
  } catch (err) {
    console.error('[OAuth] callback FAILED', { provider: providerName, businessId: claims.businessId, userId: claims.userId, error: err.message, stack: err.stack })
    bounce('error', 'Could not finish connecting — check server logs')
  }
})

app.post('/api/email/disconnect', requireBusiness, async (req, res) => {
  const providerName = req.body?.provider === 'microsoft' ? 'microsoft' : 'gmail'
  const { error } = await authClient.from('email_accounts').delete()
    .eq('business_id', req.businessId).eq('user_id', req.userId).eq('provider', providerName)
  if (error) return res.status(500).json({ error: 'Failed to disconnect' })
  res.json({ ok: true })
})

app.post('/api/email/send', requireBusiness, async (req, res) => {
  // attachment: {filename, contentBase64, mimeType} — the client generates the
  // PDF itself (jsPDF, same renderer the old download button used) and hands
  // it over base64-encoded so nothing needs to touch the user's downloads
  // folder. quoteId/invoiceId/type are optional — set them to also record this
  // send in email_logs (the structured "quote/invoice sent" audit trail,
  // distinct from the `emails` table which mirrors the whole Gmail thread).
  const { to, subject, bodyText, bodyHtml, customerId, threadId, inReplyTo, references, attachment, quoteId, invoiceId, type } = req.body || {}
  if (!to || !subject) return res.status(400).json({ error: 'Missing to/subject' })
  let custId = customerId || null
  let referencesValidated = false
  try {
    // The service-role client bypasses RLS: check every supplied reference
    // before refreshing provider tokens, sending mail, or recording activity.
    for (const [table, id] of [['customers', customerId], ['quotes', quoteId], ['invoices', invoiceId]]) {
      if (!id) continue
      if (typeof id !== 'string') return res.status(400).json({ error: 'Invalid email reference' })
      const { data, error } = await authClient.from(table).select('id')
        .eq('business_id', req.businessId).eq('id', id).maybeSingle()
      if (error) throw error
      if (!data) return res.status(404).json({ error: 'Email reference not found' })
    }
    referencesValidated = true
    const auth = await getValidAccessToken(req.businessId, req.userId, 'gmail')
    if (!auth) return res.status(400).json({ error: 'Connect your Gmail account first (Connections)' })

    const sent = await gmail.sendMessage(auth.accessToken, {
      from: auth.account.email_address, to, subject, bodyText, bodyHtml, threadId, inReplyTo, references, attachment
    })

    if (!custId) {
      const { data: cust } = await authClient.from('customers').select('id')
        .eq('business_id', req.businessId).ilike('email', escLike(to)).maybeSingle()
      custId = cust?.id || null
    }
    await authClient.from('emails').insert({
      business_id: req.businessId, account_id: auth.account.id, customer_id: custId,
      provider_message_id: sent.id, thread_id: sent.threadId, direction: 'sent',
      from_address: auth.account.email_address, to_addresses: to, subject, body_text: bodyText, body_html: bodyHtml || null,
      snippet: (bodyText || (bodyHtml || '').replace(/<[^>]+>/g, ' ')).slice(0, 140), sent_at: new Date().toISOString()
    })
    if (custId) {
      await authClient.from('activity_log').insert({
        business_id: req.businessId, customer_id: custId, type: 'email_sent',
        summary: 'Email sent: ' + subject, created_by: req.userId
      })
    }
    if (type) {
      await authClient.from('email_logs').insert({
        business_id: req.businessId, customer_id: custId, quote_id: quoteId || null, invoice_id: invoiceId || null,
        type, recipient: to, subject, body: bodyText || bodyHtml || null, sent_at: new Date().toISOString(), status: 'sent'
      })
    }
    res.json({ ok: true, id: sent.id, threadId: sent.threadId })
  } catch (err) {
    console.error('POST /api/email/send', err)
    if (type && referencesValidated) {
      await authClient.from('email_logs').insert({
        business_id: req.businessId, customer_id: custId, quote_id: quoteId || null, invoice_id: invoiceId || null,
        type, recipient: to, subject, body: bodyText || bodyHtml || null, sent_at: null, status: 'failed'
      }).catch(() => {})
    }
    res.status(500).json({ error: 'Failed to send email' })
  }
})


/* =====================================================================
   CALENDAR — Google Calendar (OAuth, same signState()/encryptToken()
   machinery as email above) and Apple/iCal (read-only ICS feed subscription,
   no OAuth available for a generic public feed URL). Both write into the
   same calendar_connections/calendar_events tables so the scheduling UI
   doesn't need to know which provider a busy block came from.

   NOT LIVE without credentials: Google Calendar needs
   GOOGLE_CALENDAR_CLIENT_ID/SECRET (or reuses GMAIL_CLIENT_ID/SECRET, see
   providers/googleCalendar.js) set in the backend environment — every route
   below checks isConfigured() first and returns 503 until then. The iCal
   routes need no credentials and work as soon as the schema migration
   (schema-calendar-and-checklists.sql) has been run.
   ===================================================================== */
app.get('/api/calendar/connections', requireBusiness, async (req, res) => {
  const { data, error } = await authClient.from('calendar_connections_status').select('*')
    .eq('business_id', req.businessId).eq('user_id', req.userId)
  if (error) return res.status(500).json({ error: 'Failed to load calendar connections' })
  res.json({ connections: data || [], googleConfigured: googleCalendar.isConfigured() })
})

function googleCalendarRedirectUri(req) {
  // Pin both OAuth legs to the canonical Render origin. Deriving the URI
  // independently from the proxy Host header is a common source of Google's
  // "Access blocked / invalid request" redirect_uri errors.
  const configured = (process.env.PUBLIC_BACKEND_URL || `https://${req.get('host')}`).replace(/\/+$/, '')
  let origin
  try { origin = new URL(configured).origin } catch { throw new Error('PUBLIC_BACKEND_URL must be a valid HTTPS origin') }
  if (!origin.startsWith('https://')) throw new Error('PUBLIC_BACKEND_URL must use HTTPS')
  return origin + '/api/calendar/oauth/callback/google'
}

app.get('/api/calendar/oauth/start', requireBusiness, (req, res) => {
  // See the matching comment on /api/email/oauth/start — every path here
  // must return JSON, never let a throw fall through to Express's default
  // HTML error page (that's what made the undeclared-SYNC_KEY bug surface
  // client-side as a generic, misleading "check your internet" error).
  try {
    if (!googleCalendar.isConfigured()) return res.status(503).json({ error: 'Google Calendar is not configured on this server yet' })
    const origin = String(req.query.origin || '').slice(0, 200)
    if (!/^https?:\/\/[a-zA-Z0-9.-]+(:\d+)?$/.test(origin)) return res.status(400).json({ error: 'Missing or invalid origin' })
    const redirectUri = googleCalendarRedirectUri(req)
    const state = signState({ businessId: req.businessId, userId: req.userId, provider: 'google', origin, nonce: crypto.randomUUID() })
    console.log('[Calendar OAuth] authorization request', { redirectUri })
    res.json({ url: googleCalendar.getAuthUrl(redirectUri, state) })
  } catch (err) {
    console.error('Calendar OAuth start failed', { businessId: req.businessId, error: err.message, stack: err.stack })
    res.status(500).json({ error: 'Could not start the connection: ' + err.message })
  }
})

app.get('/api/calendar/oauth/callback/google', async (req, res) => {
  const claims = verifyState(req.query.state)
  const bounce = (status, msg) => res.redirect((claims?.origin || '/') + `/index.html?calendar_connect=${status}` + (msg ? `&msg=${encodeURIComponent(msg)}` : ''))
  if (req.query.error) return bounce('error', String(req.query.error))
  if (!claims) return bounce('error', 'That connection request expired or was invalid — please try again')
  if (!googleCalendar.isConfigured()) return bounce('error', 'Google Calendar is not configured')
  try {
    const redirectUri = googleCalendarRedirectUri(req)
    const tok = await googleCalendar.exchangeCode(req.query.code, redirectUri)
    const { error } = await authClient.from('calendar_connections').upsert({
      business_id: claims.businessId, user_id: claims.userId, provider: 'google', ical_url: '',
      encrypted_tokens: encryptToken(JSON.stringify({ access_token: tok.access_token, refresh_token: tok.refresh_token, expiry: Date.now() + (tok.expires_in || 3600) * 1000 })),
      sync_status: 'pending', sync_error: null
    }, { onConflict: 'business_id,user_id,provider,ical_url' })
    if (error) throw error
    bounce('success')
  } catch (err) {
    console.error('Calendar OAuth callback failed', err)
    bounce('error', 'Could not finish connecting — check server logs')
  }
})

app.post('/api/calendar/disconnect', requireBusiness, async (req, res) => {
  const provider = req.body?.provider === 'ical' ? 'ical' : 'google'
  const q = authClient.from('calendar_connections').delete().eq('business_id', req.businessId).eq('user_id', req.userId).eq('provider', provider)
  const { error } = provider === 'ical' && req.body?.icalUrl ? await q.eq('ical_url', req.body.icalUrl) : await q
  if (error) return res.status(500).json({ error: 'Failed to disconnect' })
  res.json({ ok: true })
})

async function getGoogleCalendarToken(businessId, userId) {
  const { data: conn } = await authClient.from('calendar_connections').select('*')
    .eq('business_id', businessId).eq('user_id', userId).eq('provider', 'google').maybeSingle()
  if (!conn || !conn.encrypted_tokens) return null
  const tok = JSON.parse(decryptToken(conn.encrypted_tokens))
  if (Date.now() > tok.expiry - 60000) {
    const refreshed = await googleCalendar.refreshAccessToken(tok.refresh_token)
    tok.access_token = refreshed.access_token
    tok.expiry = Date.now() + (refreshed.expires_in || 3600) * 1000
    await authClient.from('calendar_connections').update({
      encrypted_tokens: encryptToken(JSON.stringify(tok))
    }).eq('id', conn.id)
  }
  return { accessToken: tok.access_token, connection: conn }
}

app.post('/api/calendar/sync', requireBusiness, async (req, res) => {
  if (!googleCalendar.isConfigured()) return res.status(503).json({ error: 'Google Calendar is not configured on this server yet' })
  try {
    const auth = await getGoogleCalendarToken(req.businessId, req.userId)
    if (!auth) return res.status(400).json({ error: 'Connect Google Calendar first' })
    const timeMinIso = new Date().toISOString()
    const timeMaxIso = new Date(Date.now() + 180 * 24 * 60 * 60 * 1000).toISOString()
    const events = await googleCalendar.listEvents(auth.accessToken, { timeMinIso, timeMaxIso })
    for (const ev of events) {
      await authClient.from('calendar_events').upsert({
        business_id: req.businessId, user_id: req.userId, connection_id: auth.connection.id,
        external_id: ev.externalId, title: ev.title, start_time: ev.start, end_time: ev.end, busy_status: ev.busyStatus
      }, { onConflict: 'connection_id,external_id' })
    }
    await authClient.from('calendar_connections').update({ sync_status: 'ok', sync_error: null, last_synced_at: new Date().toISOString() }).eq('id', auth.connection.id)
    res.json({ ok: true, imported: events.length })
  } catch (err) {
    console.error('POST /api/calendar/sync', err)
    const msg = err.code === 'AUTH_EXPIRED' ? 'Google Calendar connection expired — please reconnect' : 'Sync failed'
    try {
      const { data: conn } = await authClient.from('calendar_connections').select('id').eq('business_id', req.businessId).eq('user_id', req.userId).eq('provider', 'google').maybeSingle()
      if (conn) await authClient.from('calendar_connections').update({ sync_status: 'error', sync_error: msg }).eq('id', conn.id)
    } catch { /* best-effort status update — sync failure itself is already being reported below */ }
    res.status(err.code === 'AUTH_EXPIRED' ? 401 : 500).json({ error: msg })
  }
})

// Push a TurnKey job onto the technician's connected Google Calendar as an
// event, keeping it in sync as the job is booked/rescheduled/cancelled.
// Silently no-ops (ok:true, skipped:true) if Google Calendar isn't connected
// — this route is called unconditionally from confirmSchedule()/cancelJob(),
// same "quietly do nothing extra" pattern as everywhere else in the app that
// only activates once a business has actually connected something.
app.post('/api/calendar/push-job', requireBusiness, async (req, res) => {
  if (!googleCalendar.isConfigured()) return res.json({ ok: true, skipped: true })
  try {
    const auth = await getGoogleCalendarToken(req.businessId, req.userId)
    if (!auth) return res.json({ ok: true, skipped: true })
    const { googleEventId, deleted, summary, description, startIso, endIso, location } = req.body || {}
    if (deleted) {
      if (googleEventId) await googleCalendar.deleteEvent(auth.accessToken, googleEventId)
      return res.json({ ok: true, deleted: true })
    }
    if (!summary || !startIso || !endIso) return res.status(400).json({ error: 'summary, startIso and endIso are required' })
    if (googleEventId) {
      await googleCalendar.updateEvent(auth.accessToken, googleEventId, { summary, description, startIso, endIso, location })
      return res.json({ ok: true, googleEventId })
    }
    const created = await googleCalendar.createEvent(auth.accessToken, { summary, description, startIso, endIso, location })
    res.json({ ok: true, googleEventId: created.id })
  } catch (err) {
    console.error('POST /api/calendar/push-job', err)
    // Best-effort: a push failure shouldn't block the job being scheduled in
    // TurnKey itself, so this reports ok:false without a 500 — the frontend
    // just skips updating the stored googleEventId and moves on.
    res.json({ ok: false, error: 'Could not sync to Google Calendar' })
  }
})

app.post('/api/calendar/ical/connect', requireBusiness, async (req, res) => {
  const url = String(req.body?.url || '').trim()
  if (!/^https:\/\//.test(url)) return res.status(400).json({ error: 'A valid https:// feed URL is required' })
  try {
    const events = await fetchIcs(url) // validate the feed actually parses before saving it
    const { data: conn, error } = await authClient.from('calendar_connections').upsert({
      business_id: req.businessId, user_id: req.userId, provider: 'ical', ical_url: url,
      sync_status: 'ok', sync_error: null, last_synced_at: new Date().toISOString()
    }, { onConflict: 'business_id,user_id,provider,ical_url' }).select('*').maybeSingle()
    if (error) throw error
    for (const ev of events) {
      await authClient.from('calendar_events').upsert({
        business_id: req.businessId, user_id: req.userId, connection_id: conn.id,
        external_id: ev.externalId, title: ev.title, start_time: ev.start, end_time: ev.end, busy_status: 'busy'
      }, { onConflict: 'connection_id,external_id' })
    }
    res.json({ ok: true, imported: events.length })
  } catch (err) {
    console.error('POST /api/calendar/ical/connect', err)
    res.status(400).json({ error: 'Could not read that calendar feed — check the URL and that it\'s a public iCal/ICS link' })
  }
})

app.post('/api/calendar/ical/sync', requireBusiness, async (req, res) => {
  const url = String(req.body?.url || '').trim()
  try {
    const { data: conn } = await authClient.from('calendar_connections').select('*')
      .eq('business_id', req.businessId).eq('user_id', req.userId).eq('provider', 'ical').eq('ical_url', url).maybeSingle()
    if (!conn) return res.status(404).json({ error: 'That calendar feed is not connected' })
    const events = await fetchIcs(url)
    for (const ev of events) {
      await authClient.from('calendar_events').upsert({
        business_id: req.businessId, user_id: req.userId, connection_id: conn.id,
        external_id: ev.externalId, title: ev.title, start_time: ev.start, end_time: ev.end, busy_status: 'busy'
      }, { onConflict: 'connection_id,external_id' })
    }
    await authClient.from('calendar_connections').update({ sync_status: 'ok', sync_error: null, last_synced_at: new Date().toISOString() }).eq('id', conn.id)
    res.json({ ok: true, imported: events.length })
  } catch (err) {
    console.error('POST /api/calendar/ical/sync', err)
    res.status(500).json({ error: 'Sync failed — the feed may be temporarily unreachable' })
  }
})

/* ===== Time-based lifecycle emails (day-before job reminders, overdue invoice
   nags) — these can't fire from a client state transition like the rest of the
   lifecycle emails do, so they're swept here instead. Not triggered by anything
   in this app: point an external scheduler (Render Cron Job, GitHub Actions
   scheduled workflow, cron-job.org, etc.) at this route once a day, e.g.:
     curl -X POST https://<this-backend>/api/automations/run-due -H "X-Automation-Key: <AUTOMATION_CRON_KEY>"
   Protected by a shared secret (not a business session) since it's meant to be
   called by infrastructure, not a signed-in user, and must sweep every
   business in one pass. */
const AUTOMATION_LIFECYCLE_DEFAULTS = {
  day_before_reminder: { subject: 'Reminder: {{business_name}} is coming tomorrow', body: "Hi {{customer_name}}, just a reminder we'll be at {{job_address}} tomorrow ({{scheduled_date}}). Let us know if anything's changed." },
  invoice_overdue: { subject: 'Reminder: invoice from {{business_name}} is overdue', body: "Hi {{customer_name}}, just a friendly reminder that your invoice for {{invoice_total}} is now overdue. Reply if you'd like to sort out payment or have any questions." }
}
function fillAutomationTemplate(str, vars) {
  return (str || '').replace(/\{\{\s*([a-z_]+)\s*\}\}/gi, (m, k) => (vars[k] != null ? vars[k] : m))
}
// Owner-facing push counterpart to sendAutomationEmail() above, for the two
// events that (like invoice_overdue) have no real-time trigger to hook —
// "tomorrow" and "today" are just true as of the date, not something that
// "happens" — so both ride this same daily sweep instead. Reuses
// lifecycle_email_log for dedup (same table sendAutomationEmail() already
// checks, just a distinct key namespace: '..._push' vs the plain email
// key) rather than a new table, since the check-then-insert pattern it
// already provides is exactly what's needed here too.
async function sendJobOwnerPushOnce(businessId, job, pushKey, notifyOpts) {
  const { data: already } = await authClient.from('lifecycle_email_log').select('id')
    .eq('business_id', businessId).eq('job_id', job.id).eq('key', pushKey).maybeSingle()
  if (already) return false
  await sendNotification(authClient, { business_id: businessId, ...notifyOpts })
  await authClient.from('lifecycle_email_log').insert({ business_id: businessId, job_id: job.id, key: pushKey })
  return true
}
const AUTOMATIC_CUSTOMER_FOLLOWUPS_ENABLED = false;
async function sendAutomationEmail(businessId, job, key, invoice) {
  if (!AUTOMATIC_CUSTOMER_FOLLOWUPS_ENABLED) return false;
  const { data: already } = await authClient.from('lifecycle_email_log').select('id')
    .eq('business_id', businessId).eq('job_id', job.id).eq('key', key).maybeSingle()
  if (already) return false // already sent for this job+key — never double-send
  const { data: tplRow } = await authClient.from('lifecycle_emails').select('*')
    .eq('business_id', businessId).eq('key', key).maybeSingle()
  if (tplRow && tplRow.enabled === false) return false
  const { data: customer } = await authClient.from('customers').select('*').eq('id', job.customer_id).maybeSingle()
  if (!customer || !customer.email) return false
  const { data: accounts } = await authClient.from('email_accounts').select('*')
    .eq('business_id', businessId).eq('provider', 'gmail').limit(1)
  const acct = accounts && accounts[0]
  if (!acct) return false // no Gmail connected for this business — silent skip, same as the client-side sender
  const auth = await getValidAccessToken(businessId, acct.user_id, 'gmail')
  if (!auth) return false
  const { data: biz } = await authClient.from('businesses').select('*').eq('id', businessId).maybeSingle()
  const vars = {
    customer_name: (customer.name || '').split(' ')[0] || customer.name || 'there',
    business_name: (biz && biz.name) || 'Your Business',
    quote_total: '',
    invoice_total: invoice ? ('$' + Math.round(invoice.amount || 0).toLocaleString('en-NZ')) : '',
    job_address: [customer.address, customer.suburb].filter(Boolean).join(', ') || '—',
    scheduled_date: job.scheduled_date || 'to be confirmed'
  }
  const defaults = AUTOMATION_LIFECYCLE_DEFAULTS[key] || {}
  const subject = fillAutomationTemplate((tplRow && tplRow.subject) || defaults.subject || key, vars)
  const bodyText = fillAutomationTemplate((tplRow && tplRow.body) || defaults.body || '', vars)
  const bodyHtml = `<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:520px;margin:0 auto;color:#1a1a1a;line-height:1.6"><p>${bodyText.replace(/\n/g, '<br>')}</p></div>`
  const sent = await gmail.sendMessage(auth.accessToken, { from: auth.account.email_address, to: customer.email, subject, bodyText, bodyHtml })
  await authClient.from('emails').insert({
    business_id: businessId, account_id: auth.account.id, customer_id: customer.id,
    provider_message_id: sent.id, thread_id: sent.threadId, direction: 'sent',
    from_address: auth.account.email_address, to_addresses: customer.email, subject,
    body_text: bodyText, body_html: bodyHtml, snippet: bodyText.slice(0, 140), sent_at: new Date().toISOString()
  })
  await authClient.from('lifecycle_email_log').insert({ business_id: businessId, job_id: job.id, key })
  await authClient.from('activity_log').insert({ business_id: businessId, customer_id: customer.id, job_id: job.id, type: 'email_sent', summary: subject })
  return true
}
app.post('/api/automations/run-due', async (req, res) => {
  const cronKey = process.env.AUTOMATION_CRON_KEY || ''
  if (!cronKey) return res.status(501).json({ error: 'AUTOMATION_CRON_KEY not configured — set it in the backend environment to enable this sweep' })
  const provided = Buffer.from(req.get('X-Automation-Key') || '')
  const expected = Buffer.from(cronKey)
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) return res.status(401).json({ error: 'Invalid automation key' })
  try {
    const results = { day_before_reminder: 0, job_tomorrow_push: 0, job_today_push: 0, invoice_overdue: 0, errors: 0 }
    const today = new Date(); today.setUTCHours(0, 0, 0, 0)
    const tomorrow = new Date(today); tomorrow.setUTCDate(tomorrow.getUTCDate() + 1)
    const tomorrowISO = tomorrow.toISOString().slice(0, 10)
    const todayISO = today.toISOString().slice(0, 10)

    const { data: jobs } = await authClient.from('jobs').select('*').eq('scheduled_date', tomorrowISO).eq('status', 'scheduled')
    for (const job of jobs || []) {
      try { if (await sendAutomationEmail(job.business_id, job, 'day_before_reminder')) results.day_before_reminder++ }
      catch (e) { console.error('day_before_reminder failed for job', job.id, e); results.errors++ }
      try {
        const { data: customer } = await authClient.from('customers').select('name').eq('id', job.customer_id).maybeSingle()
        if (await sendJobOwnerPushOnce(job.business_id, job, 'job_tomorrow_push', {
          type: 'job_tomorrow', title: 'Job scheduled for tomorrow',
          message: (customer && customer.name ? customer.name : 'A customer') + "'s job is scheduled for tomorrow",
          url: '/index.html?open=calendar'
        })) results.job_tomorrow_push++
      } catch (e) { console.error('job_tomorrow push failed for job', job.id, e); results.errors++ }
    }

    const { data: todayJobs } = await authClient.from('jobs').select('*').eq('scheduled_date', todayISO).eq('status', 'scheduled')
    for (const job of todayJobs || []) {
      try {
        const { data: customer } = await authClient.from('customers').select('name').eq('id', job.customer_id).maybeSingle()
        if (await sendJobOwnerPushOnce(job.business_id, job, 'job_today_push', {
          type: 'job_today', title: "Today's job reminder",
          message: (customer && customer.name ? customer.name : 'A customer') + "'s job is scheduled for today",
          url: '/index.html?open=calendar'
        })) results.job_today_push++
      } catch (e) { console.error('job_today push failed for job', job.id, e); results.errors++ }
    }

    const { data: invoices } = await authClient.from('invoices').select('*').eq('paid', false).lt('due_date', todayISO)
    for (const inv of invoices || []) {
      try {
        const { data: job } = await authClient.from('jobs').select('*').eq('id', inv.job_id).maybeSingle()
        if (!job) continue
        if (await sendAutomationEmail(job.business_id, job, 'invoice_overdue', inv)) results.invoice_overdue++
        // Owner-facing push, separate from the customer-facing reminder
        // email just above — this is the only one of the 6 events with no
        // real-time trigger to hook (nothing "happens" when an invoice
        // becomes overdue, it just is, as of today's date), so it rides on
        // this same daily sweep. overdue_push_log gives it its own
        // once-ever dedupe key (invoice_id) independent of
        // lifecycle_email_log's job_id+key key, since the two are logically
        // separate notifications that could legitimately have different
        // enabled/disabled states later.
        const { data: alreadyPushed } = await authClient.from('overdue_push_log').select('id').eq('invoice_id', inv.id).maybeSingle()
        if (!alreadyPushed) {
          await sendNotification(authClient, {
            business_id: job.business_id, type: 'invoice_overdue',
            title: 'Invoice overdue',
            message: 'Invoice requires attention',
            url: '/index.html?open=pipeline'
          })
          await authClient.from('overdue_push_log').insert({ invoice_id: inv.id })
        }
      } catch (e) { console.error('invoice_overdue failed for invoice', inv.id, e); results.errors++ }
    }
    res.json({ ok: true, results })
  } catch (err) {
    console.error('POST /api/automations/run-due', err)
    res.status(500).json({ error: 'Automation sweep failed' })
  }
})

/* =====================================================================
   PAYMENTS — Stripe Payment Links, via plain REST (Basic Auth with the
   secret key as username), matching this backend's no-heavy-SDK style. NOT
   LIVE until STRIPE_SECRET_KEY is set in the backend environment — gated by
   isStripeConfigured() so every route below returns a clear 501 until then,
   same pattern as Gmail/Google Calendar. Get a key at dashboard.stripe.com
   (test mode first — sk_test_... — before switching to a live key).
   ===================================================================== */
const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || ''
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || ''
const isStripeConfigured = () => !!STRIPE_SECRET_KEY

// Lets the CRM show accurate "connected"/"not set up" state instead of a
// hardcoded "coming soon" that stayed wrong even once a business actually
// had this working (create-link has been functional all along whenever
// STRIPE_SECRET_KEY was set — the UI just never reflected that).
app.get('/api/payments/status', requireBusiness, (req, res) => {
  res.json({ configured: isStripeConfigured(), webhookConfigured: !!STRIPE_WEBHOOK_SECRET })
})

app.post('/api/payments/create-link', requireBusiness, async (req, res) => {
  if (!isStripeConfigured()) return res.status(501).json({ error: 'Stripe is not configured on this server yet — ask whoever manages your TurnKey deployment to add STRIPE_SECRET_KEY' })
  try {
    const { amountCents, description, invoiceId } = req.body || {}
    if (!amountCents || amountCents < 50) return res.status(400).json({ error: 'A valid amount (in cents, minimum 50) is required' })
    if (invoiceId) {
      if (typeof invoiceId !== 'string') return res.status(400).json({ error: 'Invalid invoice reference' })
      const { data, error } = await authClient.from('invoices').select('id')
        .eq('business_id', req.businessId).eq('id', invoiceId).maybeSingle()
      if (error) throw error
      if (!data) return res.status(404).json({ error: 'Invoice not found' })
    }
    const authHeader = 'Basic ' + Buffer.from(STRIPE_SECRET_KEY + ':').toString('base64')

    // Stripe Payment Links need a Price object first (one-off, inline price).
    const priceRes = await fetch('https://api.stripe.com/v1/prices', {
      method: 'POST',
      headers: { Authorization: authHeader, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        unit_amount: String(Math.round(amountCents)), currency: 'nzd',
        'product_data[name]': description || 'TurnKey invoice'
      })
    })
    if (!priceRes.ok) throw new Error('Stripe price creation failed: ' + await priceRes.text())
    const price = await priceRes.json()

    // metadata.invoice_id is what lets the webhook below know which invoice
    // a payment belongs to — Stripe carries Payment Link metadata through
    // onto the Checkout Session it creates when someone pays, so the
    // webhook event includes it without any extra lookup.
    const linkParams = new URLSearchParams({ 'line_items[0][price]': price.id, 'line_items[0][quantity]': '1' })
    if (invoiceId) linkParams.set('metadata[invoice_id]', String(invoiceId))
    const linkRes = await fetch('https://api.stripe.com/v1/payment_links', {
      method: 'POST',
      headers: { Authorization: authHeader, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: linkParams
    })
    if (!linkRes.ok) throw new Error('Stripe payment link creation failed: ' + await linkRes.text())
    const link = await linkRes.json()

    if (invoiceId) {
      const { error } = await authClient.from('invoices').update({ payment_link_url: link.url })
        .eq('business_id', req.businessId).eq('id', invoiceId)
      if (error) throw error
    }
    res.json({ ok: true, url: link.url })
  } catch (err) {
    console.error('POST /api/payments/create-link', err)
    res.status(500).json({ error: 'Could not create a payment link' })
  }
})

// Verifies a Stripe webhook's signature by hand (no stripe npm package, same
// no-heavy-SDK style as the rest of this backend) — implements Stripe's
// documented scheme: the header is `t=<timestamp>,v1=<hex hmac>[,v0=...]`,
// the signed payload is `${timestamp}.${rawBody}`, HMAC-SHA256'd with the
// webhook signing secret. Rejects anything older than 5 minutes (replay
// protection) same as Stripe's own official libraries do.
function verifyStripeSignature(rawBody, sigHeader, secret) {
  if (!rawBody || !sigHeader || !secret) return false
  const parts = Object.fromEntries(sigHeader.split(',').map((p) => p.split('=')))
  const timestamp = parts.t
  const expectedSig = parts.v1
  if (!timestamp || !expectedSig) return false
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false
  const signedPayload = `${timestamp}.${rawBody.toString('utf8')}`
  const computed = crypto.createHmac('sha256', secret).update(signedPayload).digest('hex')
  const a = Buffer.from(computed, 'hex')
  const b = Buffer.from(expectedSig, 'hex')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

// Stripe calls this directly (no CRM session — Stripe isn't a logged-in
// user), so it's deliberately NOT behind requireBusiness; the webhook
// signature is what proves the request is genuinely from Stripe instead.
// On a completed, paid checkout session, marks the matching invoice AND its
// job paid — the same two writes the CRM's own markPaid() does, done here
// so a customer paying via the link updates TurnKey without anyone in the
// business needing to notice and click "mark paid" themselves.
app.post('/api/payments/webhook', async (req, res) => {
  if (!STRIPE_WEBHOOK_SECRET) return res.status(501).json({ error: 'Stripe webhook secret not configured' })
  const sig = req.get('stripe-signature')
  if (!verifyStripeSignature(req.rawBody, sig, STRIPE_WEBHOOK_SECRET)) {
    return res.status(400).json({ error: 'Invalid signature' })
  }
  try {
    const event = req.body
    if (event.type === 'checkout.session.completed') {
      const session = event.data?.object || {}
      if (session.payment_status === 'paid') {
        const invoiceId = session.metadata?.invoice_id
        if (invoiceId) {
          const { data: invoice, error: invErr } = await authClient
            .from('invoices').select('id, job_id')
            .eq('id', invoiceId).maybeSingle()
          if (invErr) throw invErr
          if (invoice) {
            await authClient.from('invoices').update({
              paid: true, payment_status: 'paid', payment_date: new Date().toISOString(), payment_method: 'Card (Stripe)'
            }).eq('id', invoice.id)
            if (invoice.job_id) {
              await authClient.from('jobs').update({ status: 'paid' }).eq('id', invoice.job_id)
            }
            // This Stripe path bypasses markPaid() (index.html) entirely —
            // that's the only place the existing email notifyOwner(
            // 'payment_received',...) call lives, so without this a
            // Stripe-paid invoice got no owner alert of any kind. amount
            // comes from the invoice row itself (session.amount_total is in
            // cents and Stripe-specific; the invoice's own NZD amount is
            // what the rest of the app already displays everywhere else).
            const { data: invRow } = await authClient.from('invoices').select('business_id, amount').eq('id', invoice.id).maybeSingle()
            if (invRow) {
              let customerName = 'A customer'
              if (invoice.job_id) {
                const { data: job } = await authClient.from('jobs').select('customer_id, details').eq('id', invoice.job_id).maybeSingle()
                if (job?.customer_id) {
                  const { data: cust } = await authClient.from('customers').select('name').eq('id', job.customer_id).maybeSingle()
                  customerName = cust?.name || job.details?.name || customerName
                }
              }
              sendNotification(authClient, {
                business_id: invRow.business_id, type: 'payment_received',
                title: 'Payment received',
                message: 'Payment received from ' + customerName,
                url: '/index.html?open=pipeline'
              }).catch((e) => console.error('payment_received notification failed', e))
            }
          } else {
            console.error('Stripe webhook: no invoice found for id', invoiceId)
          }
        } else {
          console.error('Stripe webhook: checkout.session.completed with no invoice_id metadata — payment link may have been created before metadata support was added')
        }
      }
    }
    // Any other event type: acknowledge and ignore — Stripe retries on
    // anything but a 2xx, so unhandled-but-irrelevant events must still 200.
    res.json({ received: true })
  } catch (err) {
    console.error('POST /api/payments/webhook', err)
    // Still 200: our own error shouldn't make Stripe hammer retries for an
    // event we may have already partially processed (invoice updated,
    // job update failed, say) — the failure is logged for manual follow-up.
    res.json({ received: true, warning: 'Processed with errors — check server logs' })
  }
})

/* =====================================================================
   AI MARKETING — generates ad copy/captions/campaigns using Claude, grounded
   in the business's own real services/region so it never invents an offer
   that doesn't exist. NOT LIVE until ANTHROPIC_API_KEY is set in the backend
   environment.
   ===================================================================== */
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || ''
const isAiConfigured = () => !!ANTHROPIC_API_KEY

const marketingRateLimit = rateLimit({ windowMs: 60 * 60 * 1000, max: 20, key: req => req.businessId })
app.post('/api/ai/marketing', requireBusiness, marketingRateLimit, async (req, res) => {
  if (!isAiConfigured()) return res.status(501).json({ error: 'AI assistant is not configured on this server yet — ask whoever manages your TurnKey deployment to add ANTHROPIC_API_KEY' })
  try {
    const { data: staff, error } = await authClient.from('users').select('role')
      .eq('id', req.userId).eq('business_id', req.businessId).maybeSingle()
    if (error) throw error
    if (!staff || !['owner', 'manager'].includes(staff.role)) return res.status(403).json({ error: 'Owner or manager access required' })
    const { contentType, brief, businessContext } = req.body || {}
    if (!contentType) return res.status(400).json({ error: 'A content type is required' })
    const system = 'You are a marketing copywriter for small local service businesses (exterior cleaning, roofing, ' +
      'pressure washing). Write ready-to-use copy — no placeholder brackets like [Business Name], no meta-commentary ' +
      'before or after, just the copy itself. Keep it grounded in the real business details given; don\'t invent ' +
      'services, prices, or offers the business didn\'t mention.'
    const aiRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5', max_tokens: 700, system,
        messages: [{ role: 'user', content: `Business details:\n${JSON.stringify(businessContext || {}).slice(0, 4000)}\n\nWrite a: ${String(contentType).slice(0, 100)}${brief ? '\n\nAdditional brief: ' + String(brief).slice(0, 1000) : ''}` }]
      })
    })
    if (!aiRes.ok) throw new Error('Anthropic API call failed: ' + await aiRes.text())
    const data = await aiRes.json()
    const content = (data.content || []).map(b => b.text || '').join('').trim() || 'No content returned.'
    res.json({ ok: true, content })
  } catch (err) {
    console.error('POST /api/ai/marketing', err)
    res.status(500).json({ error: 'Could not reach the AI assistant' })
  }
})

const salesPlatform=installSalesPlatform(app,{db:authClient,requireBusiness,sendNotification,getValidAccessToken})
installClaudeMcp(app,{db:authClient,requireBusiness,getMetrics:salesPlatform.getMetrics})
const leadWelcome=installLeadWelcome(app,{db:authClient,requireBusiness,getValidAccessToken})
installConversations(app,{db:authClient,requireBusiness,getValidAccessToken})
installEmailSync(app,{db:authClient,requireBusiness,getValidAccessToken,gmail,sendNotification})
installMarketingRoutes(app,{db:authClient,requireBusiness,getMetaRetrievalToken:async(businessId)=>{
  const {data,error}=await authClient.from('lead_sources').select('token_enc').eq('business_id',businessId).eq('provider','meta').maybeSingle()
  if(error)throw error
  if(!data?.token_enc)return null
  return decodeMetaCredentials(decryptToken(data.token_enc)).retrievalToken
}})
installLeadEngagement(app,{db:authClient,requireBusiness})
installPostJobChecklist(app,{db:authClient,requireBusiness})
installJobWork(app,{db:authClient,requireBusiness})
installJobCalendar(app,{db:authClient,requireBusiness,getGoogleCalendarToken,googleConfigured:googleCalendar.isConfigured})
installExtensionTransfers(app,{db:authClient,requireBusiness})
app.use('/api/pricing-learning',createPricingLearningRouter({db:authClient,requireBusiness}))
// Duet AI automation (email assistant, quoting, duration ML, scheduling, approvals).
// Defaults to Draft Only; nothing is sent or booked without an approval.
const aiAutomation=installAiAutomation(app,{db:authClient,requireBusiness,readServiceM8List:salesPlatform.readList,startWorkers:STORAGE==='supabase',getValidAccessToken,gmail,salesPlatform,frontendOrigin,sendNotification})

// ServiceM8 integration — all routes/logic in servicem8Routes.js,
// servicem8Sync.js, servicem8Webhooks.js and providers/servicem8.js;
// mounted here as a self-contained router so this file's own diff stays
// minimal. requireBusiness/authClient/OAUTH_STATE_SECRET are the same
// instances every other integration above already uses.
app.use('/api/servicem8', createServiceM8Router({
  authClient,
  requireBusiness,
  oauthStateSecret: OAUTH_STATE_SECRET,
  backendPublicUrl: (req) => `https://${req.get('host')}`
}))

app.listen(PORT, () => {
  if(STORAGE==='supabase'){metaLeadSync.start();leadWelcome.start()}
  console.log(`🚀 TurnKey backend running on port ${PORT}`)
  console.log(`📦 Storage mode: ${STORAGE}`)
  // Loud and specific on purpose — "push notifications aren't delivering"
  // is otherwise nearly undiagnosable from the frontend alone (permission
  // grant + subscription capture happen there and succeed independently of
  // this), and the two most common misconfigurations look identical from
  // the outside (a business/device with push never enabled, vs. this
  // server never having a REST key at all) unless this is named explicitly
  // at boot, once, where whoever deployed this will actually see it.
  if (isOneSignalConfigured()) {
    console.log('✅ OneSignal push configured (ONESIGNAL_APP_ID + ONESIGNAL_API_KEY both set)')
  } else {
    const missing = [!process.env.ONESIGNAL_APP_ID && 'ONESIGNAL_APP_ID', !process.env.ONESIGNAL_API_KEY && 'ONESIGNAL_API_KEY'].filter(Boolean)
    console.warn(`⚠️  OneSignal push NOT configured — missing ${missing.join(' and ')} in this server's environment. Every sendNotification() call will write the in-app notification row but skip the actual push (see [Notify] logs). Get these from OneSignal dashboard → Settings → Keys & IDs, then set them here (NOT in Netlify — that's TURNKEY_ONESIGNAL_APP_ID, a different, frontend-only variable).`)
  }
  // Same "loud and specific at boot" treatment as OneSignal above —
  // "Connect Gmail does nothing after I approve on Google's screen" is
  // otherwise nearly undiagnosable, because the failure happens entirely
  // server-side, after Google's own redirect, with nothing for the browser
  // to show except whatever the callback's error bounce says (and if
  // EMAIL_TOKEN_KEY specifically is missing, encryptToken() throws AFTER a
  // successful token exchange — the connection silently never saves).
  if (gmail.isConfigured() && process.env.EMAIL_TOKEN_KEY) {
    console.log('✅ Gmail OAuth configured (GMAIL_CLIENT_ID + GMAIL_CLIENT_SECRET + EMAIL_TOKEN_KEY all set)')
  } else {
    const missing = [!process.env.GMAIL_CLIENT_ID && 'GMAIL_CLIENT_ID', !process.env.GMAIL_CLIENT_SECRET && 'GMAIL_CLIENT_SECRET', !process.env.EMAIL_TOKEN_KEY && 'EMAIL_TOKEN_KEY'].filter(Boolean)
    const consequence = (!process.env.GMAIL_CLIENT_ID || !process.env.GMAIL_CLIENT_SECRET)
      ? 'Connect Gmail will fail immediately with a 503, before reaching Google.'
      : 'Connect Gmail will reach Google and get approved, then fail silently from the browser side when the callback tries to encrypt the token — see [OAuth] callback FAILED in these logs when that happens.'
    console.warn(`⚠️  Gmail OAuth NOT fully configured — missing ${missing.join(', ')} in this server's environment. ${consequence} See .env.example for where to get each value.`)
  }
  // Wix needs no server-wide config (its secret is generated per-business
  // in Connections) so there's nothing to diagnose at boot for it. Meta
  // webhook validation and durable-token verification have separate settings.
  if (isMetaConfigured()) {
    console.log('✅ Meta Lead Ads configured (META_APP_SECRET + META_VERIFY_TOKEN both set)')
  } else {
    const missing = [!META_APP_SECRET && 'META_APP_SECRET', !META_VERIFY_TOKEN && 'META_VERIFY_TOKEN'].filter(Boolean)
    console.warn(`⚠️  Meta Lead Ads NOT configured — missing ${missing.join(' and ')} in this server's environment. The webhook verification handshake and signature checks will both fail until these are set. See .env.example for where to get each value.`)
  }
  if (!process.env.META_APP_ID) {
    console.warn('⚠️  Meta durable-token validation unavailable — set META_APP_ID on Render; Connections will reject Meta token setup until this matches the TurnKey Meta app.')
  }
})
