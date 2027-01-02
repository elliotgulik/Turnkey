import crypto from "node:crypto";
import { claimHandoffTask } from "./handoffQueue.js";
import {completeHandoffLanes} from "./handoffParallel.js";
import {quoteJobDescription, applyLeadBadges} from "./handoffPresentation.js";
import { uploadQuoteAttachment } from "./handoffAttachment.js";
import * as gmailProvider from "./providers/gmail.js";
import { createMailboxSync } from "./emailSync.js";
import { syncHandoffContacts, fullAddress } from "./handoffContacts.js";
import { resolveHandoffCompany } from "./handoffCompany.js";
import { createRequire } from "node:module";
import { encryptToken, decryptToken } from "./crypto.js";
import * as SM from "./salesTransfer.js";
import * as serviceM8Provider from "./providers/servicem8.js";
import { performServiceM8Handoff } from "./servicem8Sync.js";
const require = createRequire(import.meta.url),
  METRICS = require("../../sales-metrics.js"),
  LEAD_IDENTITY = require("../../lead-identity.js");
const unwrap = async (q) => {
  const { data, error } = await q;
  if (error) throw error;
  return data;
};
const safeError = (e) =>
  e instanceof SM.ServiceM8Error
    ? e.message
    : e.code === "AUTH_EXPIRED"
      ? "ServiceM8 access expired. Reconnect the account."
      : e.publicMessage ||
      "The sales database or integration request failed. Check that the sales migration is applied, then retry.";
const fail = (message, status = 400) =>
  Object.assign(new Error(message), { publicMessage: message, status });
// Canonical hashing survives JSONB key ordering. Approval metadata is not quote content.
const canonical = (v) => JSON.stringify(v, (_, value) => value && typeof value === "object" && !Array.isArray(value)
  ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value);
const quoteDetails = value => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const { serviceM8Pricing, ...details } = value;
  return details;
};
const pick = (value, keys) => Object.fromEntries(keys.map(key => [key, value?.[key]]));
// Exact linked ServiceM8 profiles can repair damage from a truncated client
// load. Existing operator-entered contact values always take precedence.
export function missingServiceM8CustomerFields(customer, profile) {
  const patch={};
  for(const [key,value] of Object.entries({name:profile?.personName,email:profile?.email,phone:profile?.phone,address:profile?.address})){
    if(String(customer?.[key]||'').trim()||!String(value||'').trim())continue;
    if(key==='name'&&/^(servicem8 (booking|customer)|unknown|unnamed)$/i.test(String(value).trim()))continue;
    patch[key]=String(value).trim();
  }
  return String(customer?.name||patch.name||'').trim()?patch:{};
}
const zoneParts = (date, timeZone) => Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
  timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
}).formatToParts(date).filter(p => p.type !== "literal").map(p => [p.type, p.value]));
function serviceM8WallClock(value, timeZone) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  const normalized = raw.includes("T") ? raw : raw.replace(" ", "T");
  if (/[zZ]|[+-]\d\d:?\d\d$/.test(normalized)) {
    const date = new Date(normalized);
    return Number.isFinite(+date) ? date : null;
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(normalized);
  if (!m) return null;
  const target = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
  const calendar = new Date(target);
  if (+m[1] < 1000 || calendar.getUTCFullYear() !== +m[1] || calendar.getUTCMonth() + 1 !== +m[2] ||
      calendar.getUTCDate() !== +m[3] || +m[4] > 23 || +m[5] > 59 || +(m[6] || 0) > 59) return null;
  let guess = target;
  try {
    for (let i = 0; i < 3; i++) {
      const p = zoneParts(new Date(guess), timeZone || "UTC");
      const shown = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
      const adjustment = target - shown;
      guess += adjustment;
      if (!adjustment) break;
    }
  } catch { return null; }
  const date = new Date(guess);
  return Number.isFinite(+date) ? date : null;
}
const serviceM8Record = (data) => Array.isArray(data) ? data[0] || null : data || null;
async function serviceM8OptionalRecord(call, businessId, resource, uuid, generation) {
  if (!SM.uuid(uuid)) return null;
  try {
    return serviceM8Record((await call(businessId, `/${resource}/${uuid}.json`, { generation })).data);
  } catch (error) {
    if ([403, 404].includes(error.status)) return null;
    throw error;
  }
}
async function serviceM8OptionalList(listRemote, businessId, resource, filter, generation) {
  try {
    return await listRemote(businessId, `/${resource}.json${filter ? "?$filter=" + encodeURIComponent(filter) : ""}`, generation);
  } catch (error) {
    if ([403, 404].includes(error.status)) return [];
    throw error;
  }
}
// JobMaterial.price is the documented ex-tax SELLING unit price. Neither
// cost/displayed_cost nor a guessed GST rate may enter this display snapshot.
const serviceM8Number = value => {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) && Math.abs(number) <= 1e12 ? number : null;
};
export function serviceM8PricingSnapshot(job, materials, { currency, updatedAt = new Date().toISOString() } = {}) {
  const items = (Array.isArray(materials) ? materials : []).filter(item => item &&
    (item.active == null || [1, "1", true].includes(item.active))).sort((a, b) =>
      (serviceM8Number(a.sort_order) ?? 0) - (serviceM8Number(b.sort_order) ?? 0)).map(item => {
    const quantity = serviceM8Number(item.quantity);
    const price = serviceM8Number(item.price);
    // A displayed amount can substitute only when explicitly ex-tax. Mixed
    // inclusive/exclusive line amounts would make a single tax label misleading.
    const exclusive = [false, 0, "0", "false"].includes(item.displayed_amount_is_tax_inclusive);
    const unitPrice = price ?? (exclusive ? serviceM8Number(item.displayed_amount) : null);
    const product = quantity !== null && unitPrice !== null ? quantity * unitPrice : null;
    return { name: String(item.name || "").trim().slice(0, 200), quantity, unitPrice,
      lineTotal: product !== null && Number.isFinite(product) ? Number(product.toPrecision(15)) : null };
  }).filter(item => item.name);
  return { items, total: serviceM8Number(job.total_invoice_amount),
    currency: typeof currency === "string" && /^[A-Z]{3}$/.test(currency) ? currency : null,
    lineTaxLabel: "Line prices exclude tax", taxLabel: "Tax basis not specified", updatedAt, jobUuid: SM.uuid(job.uuid) ? job.uuid : null };
}
async function serviceM8DispatchDetails({ call, listRemote, businessId, job, activity, generation, cache, vendor }) {
  const staffIds = [...new Set([activity.staff_uuid, job.staff_uuid, job.assigned_staff_uuid].filter(SM.uuid))];
  const [company, contacts, materials, assignedStaff] = await Promise.all([
    cache ? cache.company.get(job.company_uuid) : serviceM8OptionalRecord(call, businessId, "company", job.company_uuid, generation),
    cache ? cache.contacts.get(job.company_uuid) || [] : SM.uuid(job.company_uuid)
      ? serviceM8OptionalList(listRemote, businessId, "companycontact", `company_uuid eq '${job.company_uuid}' and active eq 1`, generation)
      : [],
    cache ? cache.materials.get(job.uuid) || [] : SM.uuid(job.uuid)
      ? serviceM8OptionalList(listRemote, businessId, "jobmaterial", `job_uuid eq '${job.uuid}' and active eq 1`, generation)
      : [],
    cache ? staffIds.map(id => cache.staff.get(id)) : Promise.all(staffIds.map(id => serviceM8OptionalRecord(call, businessId, "staff", id, generation))),
  ]);
  const activeContacts = contacts.filter(contact => contact.active == null || ["1", 1, true].includes(contact.active));
  const contact = activeContacts.find(item => ["1", 1, true].includes(item.is_primary_contact)) || activeContacts[0] || null;
  const personName = [contact?.first, contact?.last].filter(Boolean).join(" ").trim() ||
    company?.name || job.company_name || job.client_name || "ServiceM8 booking";
  const serviceNames = materials.map(item => ({
    name: String(item.name || "").trim(),
    quantity: String(item.quantity || "").trim(),
  })).filter(item => item.name).slice(0, 40);
  const staffNames = assignedStaff.map(staff => [staff?.first, staff?.last].filter(Boolean).join(" ").trim()).filter(Boolean);
  const services = serviceNames.length ? serviceNames.map(item => item.name) :
    String(job.job_description || job.job_name || "").split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(0, 20);
  const pricing = serviceM8PricingSnapshot(job, materials, { currency: (cache?.vendor || vendor)?.currency });
  return {
    personName: personName.slice(0, 160),
    jobUuid: String(job.uuid || activity.job_uuid || "").slice(0, 80),
    companyName: String(company?.name || job.company_name || "").slice(0, 160),
    email: String(contact?.email || company?.email || "").slice(0, 254),
    phone: String(contact?.mobile || contact?.phone || company?.phone || "").slice(0, 80),
    address: [job.job_address, job.job_suburb, job.job_postcode].filter(Boolean).join(", ").slice(0, 500),
    services,
    lineItems: serviceNames,
    serviceM8LineItems: pricing.items,
    pricing,
    assignedStaffIds: staffIds.map(id => "servicem8:" + id),
    assignedStaff: [...new Set(staffNames)].map(name => name.slice(0, 120)),
    staffAssigned: staffIds.length > 0,
    status: String(job.status || "").slice(0, 80),
  };
}
// The reservation compares delivered/public content, not the entire CRM record.
// Full canonical version/payload validation below remains deliberately separate.
const contentFingerprint = (s) => {
  const d = s.details || {};
  return SM.hash(canonical({
    amount: s.amount,
    details: {
      ...pick(d, ["gstRegistered", "publicTerms", "jobNotes", "salesNotes"]),
      services: (d.services || []).map(line => pick(line, ["svc", "label", "qty", "priceSnapshot",
        "roofType", "storeys", "sides", "customRate", "fixedPrice", "pricingMode", "unit", "unitPrice"])),
      areaPolys: (d.areaPolys || []).map(area => ({
        ...pick(area, ["service", "svc"]),
        geoPts: area?.geoPts?.map(point => pick(point, ["lat", "lng"])),
        points: area?.points?.map(point => pick(point, ["x", "y"])),
      })),
    },
    customer: pick(s.customer, ["id", "business_id", "name", "email", "phone", "address"]),
    business: pick(s.business, ["id", "name", "phone", "email", "logo_url", "accent_color",
      "primary_color", "font_style", "header_style", "gst_number", "tax_number", "nzbn"]),
  }));
};
// Operational name/email/phone corrections can be refreshed without repricing.
// Property address and customer identity remain part of the immutable boundary.
const handoffContentBasis = snapshot => contentFingerprint({ ...snapshot,
  customer: pick(snapshot.customer, ["id", "business_id", "address"]) });
// Explicit public allowlist: never spread service rows containing internal costs.
const publicQuoteServices = services => (Array.isArray(services)?services:[]).map(line =>
  pick(line,["svc","label","qty","roofType","storeys","sides","customRate","priceSnapshot","fixedPrice","pricingMode","unit","unitPrice"]));
const publicVersion = (v) => {
  const s = v.snapshot || {}, d = s.details || {};
  return { id: v.id, fingerprint: v.fingerprint, createdAt: v.created_at,
    snapshot: { accepted: s.accepted === true, approvedAt: s.approvedAt || null, amount: s.amount,
      customer: { name: s.customer?.name, address: s.customer?.address },
      business: { name: s.business?.name },
      details: { gstRegistered: d.gstRegistered, publicTerms: d.publicTerms, jobNotes: d.jobNotes,
        services: publicQuoteServices(d.services) } } };
};
export async function allRows(db, table, businessId, columns = "*", orderBy = "id") {
  let rows = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await unwrap(
      db
        .from(table)
        .select(columns)
        .eq("business_id", businessId)
        .order(orderBy)
        .range(offset, offset + 999),
    );
    rows.push(...page);
    if (page.length < 1000) return rows;
  }
}
export function installSalesPlatform(
  app,
  {
    db,
    requireBusiness,
    sendNotification,
    env = process.env,
    fetchImpl = fetch,
    oauthProvider = serviceM8Provider,
    emailProvider = gmailProvider,
    getValidAccessToken,
  },
) {
  const backend = (env.PUBLIC_BACKEND_URL || "").replace(/\/$/, ""),
    frontend = (env.FRONTEND_URL || "https://turnkeycrm.net").replace(
      /\/$/,
      "",
    );
  const encryptionReady = (() => {
    if (!env.EMAIL_TOKEN_KEY) return false;
    try { encryptToken("servicem8-configuration-check"); return true; }
    catch { return false; }
  })();
  const oauthClientReady = !!(env.SERVICEM8_CLIENT_ID && env.SERVICEM8_CLIENT_SECRET) &&
    (typeof oauthProvider.isConfigured !== "function" || oauthProvider.isConfigured());
  const privateReady = encryptionReady && env.ENABLE_SERVICEM8_PRIVATE !== "false";
  const integrationKinds = ["handoff", "webhook", "refresh_job", "dispatch_seed"];
  const oauthReady = !!(
    oauthClientReady &&
    encryptionReady &&
    backend.startsWith("https://")
  );
  const wrap = (fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch (e) {
      console.error("[Sales platform]", e.code || e.status || e.name);
      res.status(e.status || 503).json({ error: safeError(e),
        ...(e.publicCode === "LEGACY_REVIEW_REQUIRED" ? { code: e.publicCode,
          ...(e.missingFields ? { missingFields: e.missingFields } : {}) } : {}),
        ...(e instanceof SM.ServiceM8Error ? { code: e.code, providerStatus: e.status,
          ...(e.stage ? { stage: e.stage } : {}) } : {}) });
    }
  };
  const admin = async (req, res, next) => {
    try {
      const user = await unwrap(
        db
          .from("users")
          .select("role")
          .eq("id", req.userId)
          .eq("business_id", req.businessId)
          .maybeSingle(),
      );
      if (!user || !["owner", "manager"].includes(user.role))
        return res
          .status(403)
          .json({ error: "Only an owner or manager can change integrations." });
      next();
    } catch {
      res.status(503).json({ error: "Could not verify account permissions." });
    }
  };
  const conn = (businessId) =>
    unwrap(
      db
        .from("servicem8_connections")
        .select("*")
        .eq("business_id", businessId)
        .maybeSingle(),
    );
  function connectionHealth(c) {
    const configurationMissing = [
      !encryptionReady && "EMAIL_TOKEN_KEY",
      c?.auth_mode === "oauth" && (!env.SERVICEM8_CLIENT_ID || !oauthClientReady) && "SERVICEM8_CLIENT_ID",
      c?.auth_mode === "oauth" && (!env.SERVICEM8_CLIENT_SECRET || !oauthClientReady) && "SERVICEM8_CLIENT_SECRET",
    ].filter(Boolean);
    let credentialsReady = !!c && encryptionReady;
    if (credentialsReady) {
      try {
        credentialsReady = c.auth_mode === "api_key" ? !!decryptToken(c.api_key_enc)
          : c.auth_mode === "oauth" && !!decryptToken(c.access_token_enc) && !!decryptToken(c.refresh_token_enc);
      } catch { credentialsReady = false; }
    }
    const reconnectRequired = !!c && (!credentialsReady ||
      /ServiceM8 access expired|ServiceM8 rejected this API key|permissions are insufficient|credentials cannot be read|incomplete credentials|before refreshed credentials could be saved/i.test(c.last_error || ""));
    return { encryptionConfigured: encryptionReady, serverConfigured: !configurationMissing.length,
      configurationMissing, credentialsReady, reconnectRequired };
  }
  async function credentials(businessId) {
    let c = await conn(businessId);
    if (!c)
      throw fail("ServiceM8 is disconnected. Connect it in Connections.", 409);
    const readCredentials = (row) => {
      try {
        const creds = row.auth_mode === "api_key"
          ? { apiKey: decryptToken(row.api_key_enc) }
          : { access_token: decryptToken(row.access_token_enc), refresh_token: decryptToken(row.refresh_token_enc) };
        if (row.auth_mode === "api_key" ? !creds.apiKey : !creds.access_token || !creds.refresh_token)
          throw Error("Empty credentials");
        return creds;
      } catch {
        throw fail("ServiceM8 credentials cannot be read. Check EMAIL_TOKEN_KEY and reconnect the account.", 409);
      }
    };
    let creds = readCredentials(c);
    if (
      c.auth_mode === "api_key" ||
      Date.parse(c.token_expiry) > Date.now() + 60000
    )
      return { c, creds };
    const generation = c.generation;
    const lease = new Date(Date.now() + 60000).toISOString();
    const claimed = await unwrap(
      db
        .from("servicem8_connections")
        .update({ lease_until: lease })
        .eq("business_id", businessId)
        .eq("generation", c.generation)
        .or("lease_until.is.null,lease_until.lt." + new Date().toISOString())
        .select("business_id"),
    );
    if (!claimed.length)
      throw fail("ServiceM8 credentials are refreshing. Retry shortly.", 409);
    try {
      c = await conn(businessId);
      if (!c || c.generation !== generation || Date.parse(c.lease_until) !== Date.parse(lease))
        throw fail("ServiceM8 connection changed during credential refresh. Retry from Connections.", 409);
      creds = readCredentials(c);
      if (!(Date.parse(c.token_expiry) > Date.now() + 60000)) {
        creds = await oauthProvider.refreshAccessToken(creds.refresh_token);
        if (!creds?.access_token || !creds?.refresh_token ||
            !Number.isFinite(Number(creds.expires_in || 3600)) || Number(creds.expires_in || 3600) <= 0)
          throw fail("ServiceM8 returned incomplete credentials. Reconnect the account.", 409);
        const saved = await unwrap(
          db
            .from("servicem8_connections")
            .update({
              access_token_enc: encryptToken(creds.access_token),
              refresh_token_enc: encryptToken(creds.refresh_token),
              token_expiry: new Date(
                Date.now() + Number(creds.expires_in || 3600) * 1000,
              ).toISOString(),
            })
            .eq("business_id", businessId)
            .eq("generation", generation)
            .eq("lease_until", lease)
            .select("business_id"),
        );
        if (!saved.length)
          throw fail("ServiceM8 connection changed before refreshed credentials could be saved. Reconnect the account.", 409);
      }
      return { c, creds };
    } finally {
      await unwrap(
        db
          .from("servicem8_connections")
          .update({ lease_until: null })
          .eq("business_id", businessId)
          .eq("generation", generation)
          .eq("lease_until", lease),
      );
    }
  }
  const call = async (businessId, path, opts = {}) => {
    const { creds, c } = await credentials(businessId);
    if (opts.generation && opts.generation !== c.generation)
      throw fail(
        "ServiceM8 account changed during transfer. Review the connection before retrying.",
      );
    return SM.request(path, { credentials: creds, fetchImpl, ...opts });
  };
  async function account(creds) {
    let data;
    try {
      ({ data } = await SM.request("/vendor.json", { credentials: creds, fetchImpl }));
    } catch (e) {
      if (e instanceof SM.ServiceM8Error) e.stage = "account_verification";
      throw e;
    }
    const vendor = Array.isArray(data) ? data[0] : data;
    if (!vendor?.uuid)
      throw fail("ServiceM8 account identity could not be verified.");
    return vendor;
  }
  async function saveConnection(businessId, mode, creds) {
    const vendor = await account(creds),
      prior = await conn(businessId),
      token = crypto.randomBytes(32).toString("hex");
    if (prior && prior.account_uuid !== vendor.uuid)
      throw fail(
        "Disconnect the current ServiceM8 account before connecting a different company.",
        409,
      );
    const generation =
      prior?.generation ||
      SM.stableUuid("servicem8-account", businessId, vendor.uuid);
    const history = await unwrap(
      db
        .from("external_object_mappings")
        .select("connection_generation")
        .eq("business_id", businessId)
        .neq("connection_generation", generation)
        .limit(1),
    );
    if (history.length)
      throw fail(
        "This business has transfers linked to a different ServiceM8 connection. Reconnect the original account or arrange an account migration.",
        409,
      );
    await unwrap(
      db
        .from("servicem8_connections")
        .upsert(
          {
            business_id: businessId,
            auth_mode: mode === "private" ? "api_key" : "oauth",
            account_uuid: vendor.uuid,
            account_name:
              vendor.name || vendor.company_name || "ServiceM8 account",
            api_key_enc: mode === "private" ? encryptToken(creds.apiKey) : null,
            access_token_enc:
              mode === "oauth" ? encryptToken(creds.access_token) : null,
            refresh_token_enc:
              mode === "oauth" ? encryptToken(creds.refresh_token) : null,
            token_expiry:
              mode === "oauth"
                ? new Date(
                    Date.now() + Number(creds.expires_in || 3600) * 1000,
                  ).toISOString()
                : null,
            scope: mode === "oauth" ? (creds.scope || null) : null,
            webhook_token_hash: SM.hash(token),
            webhook_enc: encryptToken(token),
            generation,
            last_error: null,
            webhook_subscribed_at: null,
            auto_handoff: prior?.auto_handoff || false,
          },
          { onConflict: "business_id" },
        ),
    );
    return generation;
  }
  const JOB_TIME_EVENTS = ["job.checked_in", "job.checked_out"];
  async function subscribe(businessId, objects = ["job", "jobpayment", "jobactivity"]) {
    const c = await conn(businessId);
    if (!c) throw fail("Connect ServiceM8 before connecting status updates.", 409);
    if (!c.webhook_enc) throw fail("The stored ServiceM8 webhook callback is missing. Reconnect the account.", 409);
    const generation = c.generation, tokenHash = c.webhook_token_hash;
    if (!backend.startsWith("https://"))
      throw fail("PUBLIC_BACKEND_URL must be the backend HTTPS origin.");
    const token = decryptToken(c.webhook_enc),
      callback = backend + "/api/servicem8/webhook/" + token;
    for (const object of objects) {
      await call(businessId, "/webhook_subscriptions/object", {
        base: "https://api.servicem8.com",
        generation,
        method: "POST",
        body: new URLSearchParams({
          object,
          fields: object === "job" ? "status,total_invoice_amount,invoice_sent,payment_received"
            : object === "jobpayment" ? "amount,active" : "job_uuid,staff_uuid,start_date,end_date,activity_was_scheduled,active",
          callback_url: callback,
          unique_id: "turnkey-" + c.generation + "-" + object,
        }),
      });
    }
    // Event subscriptions (not field changes): a staff member arriving at or leaving a job
    // site, for measuring time on jobs (ai/jobTime.js). Best effort: an account that cannot
    // register them keeps its object subscriptions.
    for (const event of JOB_TIME_EVENTS) {
      try {
        await call(businessId, "/webhook_subscriptions/event", {
          base: "https://api.servicem8.com", generation, method: "POST",
          body: new URLSearchParams({ event, callback_url: callback, unique_id: "turnkey-" + c.generation + "-" + event }),
        });
      } catch (error) { console.warn("[ServiceM8] event webhook not registered", event, error.status || error.message); }
    }
    const saved = await unwrap(db.from("servicem8_connections")
      .update({ webhook_subscribed_at: new Date().toISOString() })
      .eq("business_id", businessId).eq("generation", generation)
      .eq("webhook_token_hash", tokenHash).select("business_id"));
    if (!saved.length) throw fail("ServiceM8 connection changed during webhook registration. Try again.", 409);
  }
  async function inspectWebhooks(businessId, c, previousFailures) {
    const result = await call(businessId, "/webhook_subscriptions?status=all", { generation: c.generation, base: "https://api.servicem8.com" });
    if (!Array.isArray(result.data)) throw fail("ServiceM8 returned unexpected webhook subscriptions.");
    const token = c.webhook_enc ? decryptToken(c.webhook_enc) : null;
    const callback = token ? backend + "/api/servicem8/webhook/" + token : null;
    const subscriptions = ["job", "jobpayment", "jobactivity"].map(object => {
      const matches = result.data.filter(row => row.object === object && (!row.type || row.type === "object") &&
        (callback ? row.callback_url === callback : row.unique_id === `turnkey-${c.generation}-${object}`));
      const row = matches.find(item => [true, 1, "1"].includes(item.active)) || matches[0];
      const reason = row?.last_failure_reason == null ? null : String(row.last_failure_reason)
        .replace(/https?:\/\/\S+/gi, "[redacted URL]").split(token || "\u0000").join("[redacted]").slice(0, 500);
      const fields = Array.isArray(row?.fields) ? row.fields : typeof row?.fields === "string" ? row.fields.split(",") : null;
      return { object, active: !!row && [true, 1, "1"].includes(row.active), missing: !row,
        ...(fields ? { fields: fields.map(field => String(field).trim()).filter(field => /^[a-z_]+$/.test(field)).slice(0, 50) } : {}),
        lastFailureReason: reason, lastFailureAt: row?.last_failure_at || null };
    });
    if (!previousFailures) {
      const stored = await unwrap(db.from("external_object_mappings").select("snapshot").eq("business_id", businessId)
        .eq("connection_generation", c.generation).eq("object_type", "webhook_status").eq("local_id", "servicem8:webhooks").maybeSingle());
      previousFailures = stored?.snapshot?.previousFailures || [];
    }
    const snapshot = { checkedAt: new Date().toISOString(), subscriptions, previousFailures };
    await unwrap(db.from("external_object_mappings").upsert({ business_id: businessId, connection_generation: c.generation,
      object_type: "webhook_status", local_id: "servicem8:webhooks", external_uuid: c.generation, snapshot,
      synced_at: snapshot.checkedAt }, { onConflict: "business_id,connection_generation,object_type,local_id" }));
    return snapshot;
  }
  async function enqueue(businessId, kind, key, payload, { retryFailed = false } = {}) {
    const { error } = await db
      .from("integration_tasks")
      .insert({ business_id: businessId, kind, dedupe_key: key, payload });
    if (error && error.code !== "23505") throw error;
    // An explicit resend of the SAME revision used to report "queued" while
    // leaving its exhausted task failed forever. Re-arm only that failed task;
    // never reset a running/succeeded task or replace its immutable payload.
    if (error?.code === "23505" && retryFailed) {
      await unwrap(db.from("integration_tasks").update({ state: "pending", attempts: 0,
        lease_until: null, lease_token: null, last_error: null, completed_at: null,
        next_attempt_at: new Date().toISOString() })
        .eq("business_id", businessId).eq("kind", kind).eq("dedupe_key", key).eq("state", "failed"));
    }
    // Wake the worker immediately rather than waiting up to 15s for its next
    // poll — fire-and-forget so an explicit transfer/save request never
    // blocks on (or fails because of) the delivery itself; the task row
    // just queued is the actual durable record of "queued," not this call.
    // Bulk seeds wait for the background poll, keeping import IO out of the
    // calendar request even when provider mocks or adapters resolve immediately.
    if (kind !== "dispatch_seed") tick(kind === "handoff").catch((e) => console.error("[Sales handoff] immediate wake failed", e.code || e.name));
  }
  const fullImportState = c => unwrap(db.from("external_object_mappings").select("snapshot")
    .eq("business_id", c.business_id).eq("connection_generation", c.generation)
    .eq("object_type", "full_import").eq("local_id", "servicem8:full-import").maybeSingle());
  app.get(
    "/api/sales/servicem8/status",
    requireBusiness,
    wrap(async (req, res) => {
      const c = await conn(req.businessId);
      if (!c)
        return res.json({
          connected: false,
          oauthConfigured: oauthReady,
          privateEnabled: privateReady,
          ...connectionHealth(null),
          webhookSubscribed: false,
          retryAvailable: false,
        });
      const tasks = await unwrap(
        db
          .from("integration_tasks")
          .select("kind,state,attempts,next_attempt_at,last_error")
          .eq("business_id", req.businessId)
          .in("kind", integrationKinds)
          .neq("state", "succeeded"),
      );
      const mappings = await unwrap(
        db
          .from("external_object_mappings")
          .select("object_type,local_id,external_uuid,synced_at,snapshot")
          .eq("business_id", req.businessId)
          .eq("connection_generation", c.generation)
          .eq("object_type", "job"),
      );
      let webhookHealth;
      if (req.query.webhooks === "all") webhookHealth = await inspectWebhooks(req.businessId, c);
      else {
        const stored = await unwrap(db.from("external_object_mappings").select("snapshot")
          .eq("business_id", req.businessId).eq("connection_generation", c.generation)
          .eq("object_type", "webhook_status").eq("local_id", "servicem8:webhooks").maybeSingle());
        webhookHealth = stored?.snapshot || null;
      }
      const webhookDeliveryReady = ["job", "jobpayment", "jobactivity"].every(object =>
        webhookHealth?.subscriptions?.some(row => row.object === object && row.active === true));
      const health = connectionHealth(c);
      const imported = await fullImportState(c);
      const failed = tasks.filter(x => x.state === "failed");
      res.json({
        connected: true,
        ...(webhookHealth ? { webhookSubscriptions: webhookHealth.subscriptions, webhookHealth } : {}),
        privateEnabled: privateReady,
        ...health,
        webhookSubscribed: webhookDeliveryReady,
        syncMode: webhookDeliveryReady ? "webhooks_and_periodic" : "periodic",
        syncWarning: webhookDeliveryReady ? null : "ServiceM8 webhook delivery is incomplete or unverified. Background sync checks for changes every 15 minutes.",
        webhookSubscribedAt: c.webhook_subscribed_at || null,
        dispatchSeededAt: c.dispatch_seeded_at || null,
        dispatchSeedVersion: "v3",
        fullImport: imported?.snapshot || null,
        reconciliationIntervalMinutes: 15,
        scheduleSyncPermissionMissing: c.auth_mode === "oauth" && !String(c.scope || "").split(/\s+/).includes("read_schedule"),
        retryAvailable: health.serverConfigured && health.credentialsReady && !health.reconnectRequired && failed.length > 0,
        exhausted: failed.filter(x => x.attempts >= 12).length,
        autoRetrying: failed.filter(x => x.attempts < 12).length,
        accountName: c.account_name,
        accountUuid: c.account_uuid,
        mode: c.auth_mode,
        autoHandoff: c.auto_handoff,
        lastSyncAt: c.last_sync_at,
        lastError: c.last_error,
        pending: tasks.filter(
          (x) => x.state === "pending" || x.state === "running",
        ).length,
        failed: tasks.filter((x) => x.state === "failed").length,
        // Why the calendar copy is behind, when it is: the recurring sync's own state and last failure.
        calendarSync: tasks.filter((x) => x.kind === "dispatch_seed").map((x) => ({ state: x.state, attempts: x.attempts,
          nextAttemptAt: x.next_attempt_at, lastError: x.last_error ? String(x.last_error).slice(0, 300) : null })),
        // Why transfers are failing, grouped by reason, so a stuck quote can be diagnosed without database access.
        failureReasons: Object.entries(tasks.filter((x) => x.state === "failed").reduce((m, x) => {
          const k = x.kind + ": " + String(x.last_error || "no reason recorded").slice(0, 200); m[k] = (m[k] || 0) + 1; return m;
        }, {})).map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count).slice(0, 12),
        mappings,
        oauthConfigured: oauthReady,
      });
    }),
  );
  app.post(
    "/api/sales/servicem8/private",
    requireBusiness,
    admin,
    wrap(async (req, res) => {
      if (env.ENABLE_SERVICEM8_PRIVATE === "false")
        throw fail("Private connections are disabled. Use OAuth.", 403);
      if (!encryptionReady)
        throw fail("Configure EMAIL_TOKEN_KEY on the backend before connecting ServiceM8.", 503);
      if (
        typeof req.body.apiKey !== "string" ||
        req.body.apiKey.length < 16 ||
        req.body.apiKey.length > 1000
      )
        throw fail("Enter a valid private API key.");
      await saveConnection(req.businessId, "private", {
        apiKey: req.body.apiKey,
      });
      try {
        await subscribe(req.businessId);
      } catch (e) {
        await unwrap(
          db
            .from("servicem8_connections")
            .update({
              last_error:
                "Connected; webhook registration failed. Use Refresh linked jobs, or reconnect after checking permissions.",
            })
            .eq("business_id", req.businessId),
        );
      }
      res.json({ ok: true });
    }),
  );
  app.get(
    "/api/sales/servicem8/oauth/prepare",
    wrap(async (req, res) => {
      const nonce = crypto.randomBytes(32).toString("hex");
      res.cookie("sm8_oauth", nonce, {
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        maxAge: 600000,
        path: "/api/sales/servicem8/oauth/callback",
      });
      res.set("Cache-Control", "no-store");
      res
        .type("html")
        .send(
          "<!doctype html><title>Connect ServiceM8</title><p>Preparing your secure connection…</p><script>if(window.opener)window.opener.postMessage(" +
            JSON.stringify({ type: "turnkey-servicem8-ready", nonce }) +
            "," +
            JSON.stringify(frontend) +
            ");</script>",
        );
    }),
  );
  app.get(
    "/api/sales/servicem8/oauth/start",
    requireBusiness,
    admin,
    wrap(async (req, res) => {
      if (!oauthReady)
        throw fail(
          "Configure ServiceM8 OAuth and PUBLIC_BACKEND_URL on Render.",
          503,
        );
      if (!/^[a-f0-9]{64}$/.test(req.query.browser || ""))
        throw fail("Open the ServiceM8 connection window again.");
      const state = crypto.randomBytes(32).toString("hex");
      await unwrap(
        db
          .from("integration_oauth_states")
          .insert({
            digest: SM.hash(state),
            browser_hash: SM.hash(req.query.browser),
            business_id: req.businessId,
            user_id: req.userId,
            expires_at: new Date(Date.now() + 600000).toISOString(),
          }),
      );
      const redirect = backend + "/api/sales/servicem8/oauth/callback/" + state;
      res.json({
        url: oauthProvider.getAuthUrl(redirect, state, SM.SCOPES.split(" ")),
      });
    }),
  );
  app.get(
    "/api/sales/servicem8/oauth/callback/:state",
    wrap(async (req, res) => {
      const state = req.params.state,
        cookie = String(req.get("cookie") || "")
          .split(";")
          .map((x) => x.trim())
          .find((x) => x.startsWith("sm8_oauth="))
          ?.slice(10);
      res.clearCookie("sm8_oauth", {
        path: "/api/sales/servicem8/oauth/callback",
      });
      res.set("Cache-Control", "no-store");
      if (
        !/^[a-f0-9]{64}$/.test(state) ||
        !/^[a-f0-9]{64}$/.test(cookie || "") ||
        req.query.state !== state ||
        req.query.error
      )
        throw fail(
          "OAuth browser verification failed. Start again from Connections.",
          403,
        );
      const rows = await unwrap(
        db
          .from("integration_oauth_states")
          .delete()
          .eq("digest", SM.hash(state))
          .eq("browser_hash", SM.hash(cookie))
          .gt("expires_at", new Date().toISOString())
          .select("*"),
      );
      if (!rows.length)
        throw fail(
          "This connection request expired, was already used or belongs to another browser.",
          403,
        );
      const row = rows[0];
      const user = await unwrap(
        db
          .from("users")
          .select("role")
          .eq("id", row.user_id)
          .eq("business_id", row.business_id)
          .maybeSingle(),
      );
      if (!user || !["owner", "manager"].includes(user.role))
        throw fail("Account permissions changed. Start again.", 403);
      if (typeof req.query.code !== "string" || req.query.code.length > 2000)
        throw fail("ServiceM8 authorization was not completed.");
      const redirect = backend + "/api/sales/servicem8/oauth/callback/" + state;
      const creds = await oauthProvider.exchangeCode(req.query.code, redirect);
      await saveConnection(row.business_id, "oauth", creds);
      try {
        await subscribe(row.business_id);
      } catch {
        await unwrap(
          db
            .from("servicem8_connections")
            .update({
              last_error:
                "Connected, but webhook registration failed. Reconnect or use manual refresh.",
            })
            .eq("business_id", row.business_id),
        );
      }
      res.clearCookie("sm8_oauth", {
        path: "/api/sales/servicem8/oauth/callback",
      });
      res.redirect(frontend + "/index.html?servicem8=connected");
    }),
  );
  app.post(
    "/api/sales/servicem8/disconnect",
    requireBusiness,
    admin,
    wrap(async (req, res) => {
      await unwrap(
        db
          .from("servicem8_connections")
          .delete()
          .eq("business_id", req.businessId),
      );
      await unwrap(
        db
          .from("integration_tasks")
          .update({
            state: "failed",
            attempts: 12,
            lease_until: null,
            lease_token: null,
            last_error: "ServiceM8 disconnected. Reconnect and manually retry.",
          })
          .eq("business_id", req.businessId)
          .in("kind", integrationKinds)
          .neq("state", "succeeded"),
      );
      res.json({ ok: true });
    }),
  );
  app.post(
    "/api/sales/servicem8/settings",
    requireBusiness,
    admin,
    wrap(async (req, res) => {
      if (typeof req.body.autoHandoff !== "boolean")
        throw fail("Invalid handoff setting.");
      const updated = await unwrap(
        db
          .from("servicem8_connections")
          .update({ auto_handoff: req.body.autoHandoff })
          .eq("business_id", req.businessId)
          .select("business_id"),
      );
      if (!updated.length) throw fail("Connect ServiceM8 before changing settings.", 409);
      res.json({ ok: true, autoHandoff: req.body.autoHandoff });
    }),
  );
  app.post(
    "/api/sales/servicem8/webhooks",
    requireBusiness,
    admin,
    wrap(async (req, res) => {
      const c = await conn(req.businessId);
      if (!c) throw fail("Connect ServiceM8 before connecting status updates.", 409);
      const health = connectionHealth(c);
      if (!health.serverConfigured)
        throw fail("Configure " + health.configurationMissing.join(", ") + " on the backend before connecting status updates.", 503);
      if (!health.credentialsReady)
        throw fail("ServiceM8 credentials cannot be read. Check EMAIL_TOKEN_KEY and reconnect the account.", 409);
      // Registration uses the stored callback token and stable per-object unique IDs.
      // Repeated clicks are a no-op once both subscriptions have been recorded.
      try { await subscribe(req.businessId); }
      catch (e) {
        await unwrap(db.from("servicem8_connections")
          .update({ last_error: "ServiceM8 webhook registration failed. " + safeError(e) })
          .eq("business_id", req.businessId).eq("generation", c.generation)
          .eq("webhook_token_hash", c.webhook_token_hash));
        throw e;
      }
      if (/webhook registration failed/i.test(c.last_error || "")) await unwrap(db.from("servicem8_connections").update({ last_error: null })
        .eq("business_id", req.businessId).eq("generation", c.generation)
        .eq("webhook_token_hash", c.webhook_token_hash)
        .eq("last_error", c.last_error));
      const updated = await conn(req.businessId);
      if (!updated || updated.generation !== c.generation || updated.webhook_token_hash !== c.webhook_token_hash)
        throw fail("ServiceM8 connection changed during webhook registration. Try again.", 409);
      res.json({ ok: true, connected: true, ...connectionHealth(updated),
        webhookSubscribed: !!updated.webhook_subscribed_at,
        webhookSubscribedAt: updated.webhook_subscribed_at || null,
        lastError: updated.last_error || null });
    }),
  );
  // Business-scoped handoff service. The admin route and Duet AI's automatic
  // quoting share it, so a background transfer runs the same snapshot, quote,
  // contact and connection checks as the "Send quote to ServiceM8" button.
  // Callers establish authorisation: the route checks the admin role; the Duet
  // worker only ever passes the business that owns the journey it is running.
  async function queueHandoff(businessId, { jobId, mode = "approved", reviewLegacy = false, gstRegistered, userId = null } = {}) {
    if (!SM.uuid(jobId))
      throw fail("Invalid opportunity reference.");
    const job = await unwrap(
      db
        .from("jobs")
        .select("*")
        .eq("business_id", businessId)
        .eq("id", jobId)
        .maybeSingle(),
    );
    if (!job) throw fail("Opportunity not found.", 404);
    if (!["quote", "approved"].includes(mode)) throw fail("Invalid handoff mode.");
    if (mode === "approved" && !["won", "scheduled", "completed", "paid"].includes(job.status))
      throw fail("Only won sales can be transferred.");
    if (mode === "quote" && ["cancelled", "completed", "paid"].includes(job.status))
      throw fail("This job cannot be transferred as a quote.");
    const c = await conn(businessId);
    if (!c) throw fail("Connect ServiceM8 first.", 409);
    const health = connectionHealth(c);
    if (!health.serverConfigured || !health.credentialsReady || health.reconnectRequired)
      throw fail("Check ServiceM8 configuration and reconnect before transferring.", 409);
    // Pre-quote-tracking legacy jobs (won/completed with no quotes row at
    // all) can only reach "approved" mode here, and only via an explicit
    // human review — never silently fabricated during a background sync.
    // The review captures the job's existing recorded amount/details as a
    // durable quote + snapshot; nothing about the historical price changes.
    if (!job.quote_id) {
      if (mode !== "approved" || !["won", "scheduled", "completed", "paid"].includes(job.status))
        throw fail("Save a quote before transferring.", 409);
      if (reviewLegacy !== true) {
        const amount = Number(job.details?.total);
        throw Object.assign(fail(
          "This opportunity predates quote tracking and has no saved quote. Review its recorded amount and services, then retry with reviewLegacy: true.", 409),
          { publicCode: "LEGACY_REVIEW_REQUIRED", missingFields: [
            ...(Number.isFinite(amount) && amount > 0 ? [] : ["amount"]),
            ...(typeof job.details?.gstRegistered !== "boolean" ? ["gstRegistered"] : []),
          ] });
      }
      const amount = Number(job.details?.total);
      if (!Number.isFinite(amount) || amount <= 0)
        throw fail("This legacy opportunity has no recorded amount to transfer. Enter and save a quote total first.", 409);
      const created = await unwrap(db.from("quotes").insert({
        business_id: businessId, lead_id: job.customer_id, amount, status: "accepted",
      }).select("id,status,amount").single());
      await unwrap(db.from("jobs").update({ quote_id: created.id })
        .eq("id", job.id).eq("business_id", businessId));
      job.quote_id = created.id;
    }
    const q = await unwrap(db.from("quotes").select("id,status,amount")
      .eq("business_id", businessId).eq("id", job.quote_id).maybeSingle());
    if (!q) throw fail("Quote not found.", 404);
    if (mode === "quote" && q.status === "accepted") throw fail("Use approved mode for an accepted quote.", 409);
    if (mode === "approved" && q.status !== "accepted") throw fail("The quote is not approved.", 409);
    let query = db.from("quote_versions").select("*")
      .eq("business_id", businessId).eq("quote_id", q.id);
    if (mode === "approved") query = query.eq("snapshot->>accepted", "true");
    const versions = await unwrap(query.order("created_at", { ascending: false }).order("id", { ascending: false }).limit(1));
    let version = versions[0], legacy = false;
    if (!version && mode === "approved" && reviewLegacy === true) {
      const customer = await unwrap(db.from("customers").select("*").eq("business_id", businessId)
        .eq("id", job.customer_id).maybeSingle());
      const business = await unwrap(db.from("businesses").select("*").eq("id", businessId).maybeSingle());
      if (!customer?.name || !business?.name) throw fail("Review requires a saved customer and business.", 409);
      const savedGst = typeof job.details?.gstRegistered === "boolean";
      const snapshot = { provenance: "legacy-reviewed", quoteId: q.id, reviewedBy: userId,
        reviewedAt: new Date().toISOString(), gstProvenance: savedGst ? "saved-quote" : "explicit-review",
        amount: q.amount, details: { ...job.details,
          gstRegistered: savedGst ? job.details.gstRegistered : gstRegistered }, customer, business };
      if (typeof snapshot.details?.gstRegistered !== "boolean")
        throw Object.assign(fail("Legacy quote GST treatment is missing. Explicitly review GST and resend reviewLegacy: true with boolean gstRegistered; current business settings cannot substitute for it.", 409),
          { publicCode: "LEGACY_REVIEW_REQUIRED", missingFields: ["gstRegistered"] });
      version = { snapshot, fingerprint: contentFingerprint(snapshot) };
      legacy = true;
    }
    if (!version && mode === "approved") throw Object.assign(fail(
      "No immutable approved quote snapshot exists. Review the current quote amount and services, then retry with reviewLegacy: true.", 409),
      { publicCode: "LEGACY_REVIEW_REQUIRED",
        ...(typeof job.details?.gstRegistered !== "boolean" ? { missingFields: ["gstRegistered"] } : {}) });
    if (!version) throw fail("Save the quote to create a version before transferring.", 409);
    // Intake reminders, first-open/response evidence and internal cost caches
    // are not quote content. Compare the same delivered-content allowlist used
    // by the worker, retaining price, service, GST, terms and outline checks.
    if (mode === "quote" && contentFingerprint({ ...version.snapshot, amount: Number(version.snapshot.amount) }) !==
        contentFingerprint({ ...version.snapshot, amount: Number(q.amount), details: job.details }))
      throw fail("Saved quote version is out of date. Save the quote again.", 409);
    try { SM.approvedLines(version.snapshot, { mode }); }
    catch (error) { throw fail(error.message, 409); }
    const contact = await unwrap(db.from("customers").select("id,name,email,phone,address,suburb")
      .eq("business_id", businessId).eq("id", job.customer_id).maybeSingle());
    if (!contact?.name) throw fail("Save the customer's contact information before transferring.", 409);
    const contactFingerprint = SM.hash(canonical(contact));
    const handoffKey = [job.id, c.generation, mode, version.fingerprint, contactFingerprint].join(":");
    await enqueue(businessId, "handoff", handoffKey,
      { jobId: job.id, mode, generation: c.generation, quoteId: q.id, versionId: version.id,
        fingerprint: version.fingerprint, snapshot: version.snapshot,
        ...(legacy ? { reviewLegacy: true, snapshotHash: SM.hash(canonical(version.snapshot)) } : {}) },
      { retryFailed: true });
    return { handoffKey };
  }
  app.post(
    "/api/sales/servicem8/handoff",
    requireBusiness,
    admin,
    wrap(async (req, res) => {
      const { handoffKey } = await queueHandoff(req.businessId, {
        jobId: req.body.jobId, mode: req.body.mode ?? "approved", reviewLegacy: req.body.reviewLegacy === true,
        gstRegistered: req.body.gstRegistered, userId: req.userId });
      res.status(202).json({ queued: true, handoffKey });
    }),
  );
  // Completion means the worker finished every step (company, contacts, lines,
  // PDF). A 202 from queueHandoff is only an acceptance; poll this for the result.
  async function handoffStatus(businessId, rawKey) {
    const key=String(rawKey||'');
    if(!key||key.length>600)throw fail('Choose a saved transfer.',400);
    const [task,c]=await Promise.all([
      unwrap(db.from('integration_tasks').select('state,payload,last_error,created_at').eq('business_id',businessId).eq('kind','handoff').eq('dedupe_key',key).maybeSingle()),
      unwrap(db.from('servicem8_connections').select('generation').eq('business_id',businessId).maybeSingle()),
    ]);
    if(!task)throw fail('Transfer not found.',404);
    if(!c||c.generation!==task.payload.generation)throw fail('ServiceM8 connection changed. Reopen this customer.',409);
    const attachmentId=task.payload.mode==='quote'?task.payload.quoteId+':quote:'+contentFingerprint(task.payload.snapshot):task.payload.quoteId;
    const [map,attachment]=await Promise.all([
      unwrap(db.from('external_object_mappings').select('external_uuid').eq('business_id',businessId).eq('connection_generation',c.generation).eq('object_type','job').eq('local_id',task.payload.jobId).maybeSingle()),
      task.state==='succeeded'?null:unwrap(db.from('external_object_mappings').select('synced_at').eq('business_id',businessId).eq('connection_generation',c.generation).eq('object_type','attachment').eq('local_id',attachmentId).maybeSingle()),
    ]);
    const ready=task.state==='succeeded'||(!!attachment?.synced_at&&Number.isFinite(Date.parse(task.created_at))&&Date.parse(attachment.synced_at)>=Date.parse(task.created_at));
    const url=ready&&map&&SM.uuid(map.external_uuid)?'https://go.servicem8.com/OpenJob/'+map.external_uuid:null;
    return {state:task.state,url,ready:ready&&!!url,message:task.state==='failed'?(/contact has a different parent\/type|contact.*inactive/.test(task.last_error||'')?'The saved ServiceM8 contact does not match this customer or is inactive. Review the customer’s contacts in ServiceM8 before retrying. Your prices are saved.':(/attachment/.test(task.last_error||'')?'ServiceM8 could not upload the quote PDF. Your quote is saved; retry the transfer.':'ServiceM8 could not finish this transfer. Your quote is saved. Check Connections for the transfer issue, then retry.')):null};
  }
  app.get('/api/sales/servicem8/handoff-status', requireBusiness, admin, wrap(async (req,res)=>{
    res.json(await handoffStatus(req.businessId, req.query.key));
  }));
  app.get(
    "/api/public/quotes/:token/services",
    wrap(async (req,res) => {
      if(!SM.uuid(req.params.token))throw fail("Quote not found.",404);
      const quote=await unwrap(db.from("quotes").select("id,business_id,amount,status")
        .eq("public_token",req.params.token).maybeSingle());
      if(!quote)throw fail("Quote not found.",404);
      let details;
      if(quote.status==="accepted"){
        const versions=await unwrap(db.from("quote_versions").select("snapshot").eq("quote_id",quote.id)
          .eq("business_id",quote.business_id).eq("snapshot->>accepted","true").order("created_at",{ascending:false}).order("id",{ascending:false}).limit(1));
        details=versions?.[0]?.snapshot?.details;
        if(!details){
          const latest=await unwrap(db.from("quote_versions").select("snapshot").eq("quote_id",quote.id)
            .eq("business_id",quote.business_id).order("created_at",{ascending:false}).order("id",{ascending:false}).limit(1));
          details=latest?.[0]?.snapshot?.details;
        }
      }
      if(!details){
        const jobs=await unwrap(db.from("jobs").select("details").eq("quote_id",quote.id)
          .eq("business_id",quote.business_id).order("id").limit(1));
        details=jobs?.[0]?.details;
      }
      res.set("Cache-Control","no-store");
      res.json({quoteId:quote.id,amount:quote.amount,status:quote.status,services:publicQuoteServices(details?.services)});
    }),
  );
  app.get(
    "/api/sales/quotes/:quoteId/history",
    requireBusiness,
    wrap(async (req, res) => {
      if (!SM.uuid(req.params.quoteId)) throw fail("Invalid quote reference.");
      const quote = await unwrap(db.from("quotes").select("id").eq("business_id", req.businessId)
        .eq("id", req.params.quoteId).maybeSingle());
      if (!quote) throw fail("Quote not found.", 404);
      const versions = [];
      for (let offset = 0; ; offset += 1000) {
        const page = await unwrap(db.from("quote_versions").select("id,fingerprint,created_at,snapshot")
          .eq("business_id", req.businessId).eq("quote_id", quote.id)
          .order("created_at", { ascending: false }).order("id", { ascending: false }).range(offset, offset + 999));
        versions.push(...page);
        if (page.length < 1000) break;
      }
      res.set("Cache-Control", "no-store");
      res.json({ versions: versions
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || String(b.id).localeCompare(String(a.id)))
        .map(publicVersion) });
    }),
  );
  // Each failed transfer with its reason, newest first, so one stuck quote can be found and fixed.
  app.get("/api/sales/servicem8/failures", requireBusiness, admin, wrap(async (req, res) => {
    const rows = await unwrap(db.from("integration_tasks").select("kind,state,attempts,created_at,next_attempt_at,last_error,dedupe_key,payload")
      .eq("business_id", req.businessId).eq("kind", "handoff").eq("state", "failed").order("created_at", { ascending: false }).limit(200));
    res.set("Cache-Control", "no-store");
    res.json({ failures: rows.map((x) => ({ key: x.dedupe_key, jobId: x.payload?.jobId || null, quoteId: x.payload?.quoteId || null, mode: x.payload?.mode || null,
      attempts: x.attempts, createdAt: x.created_at, nextAttemptAt: x.next_attempt_at, error: String(x.last_error || "").slice(0, 500) })) });
  }));
  app.post(
    "/api/sales/servicem8/retry",
    requireBusiness,
    admin,
    wrap(async (req, res) => {
      const c = await conn(req.businessId);
      if (!c) throw fail("Connect ServiceM8 before retrying transfers.", 409);
      const health = connectionHealth(c);
      if (!health.serverConfigured) throw fail("Configure " + health.configurationMissing.join(", ") + " on the backend before retrying.", 503);
      if (health.reconnectRequired) throw fail("Reconnect ServiceM8 before retrying transfers.", 409);
      // One transfer by its key, when given: retrying everything replays weeks of old failures at once.
      const oneKey = typeof req.body?.key === "string" && req.body.key ? req.body.key.slice(0, 600) : null;
      let retry = db.from("integration_tasks")
        .update({ state: "pending", attempts: 0, lease_until: null, lease_token: null, last_error: null, next_attempt_at: new Date().toISOString() })
        .eq("business_id", req.businessId).in("kind", integrationKinds).eq("state", "failed");
      if (oneKey) retry = retry.eq("dedupe_key", oneKey);
      await unwrap(retry);
      res.json({ ok: true });
    }),
  );
  app.post(
    "/api/sales/servicem8/refresh",
    requireBusiness,
    admin,
    wrap(async (req, res) => {
      const c = await conn(req.businessId);
      if (!c) throw fail("Connect ServiceM8 first.");
      const maps = await unwrap(
        db
          .from("external_object_mappings")
          .select("external_uuid")
          .eq("business_id", req.businessId)
          .eq("connection_generation", c.generation)
          .eq("object_type", "job"),
      );
      for (const m of maps)
        await enqueue(
          req.businessId,
          "refresh_job",
          m.external_uuid + ":" + Math.floor(Date.now() / 60000),
          { uuid: m.external_uuid },
        );
      res.status(202).json({ queued: maps.length });
    }),
  );
  app.post(
    "/api/sales/servicem8/import",
    requireBusiness,
    admin,
    wrap(async (req, res) => {
      const c = await conn(req.businessId);
      if (!c) throw fail("Connect ServiceM8 first.", 409);
      const key = "full-import-v1:" + c.generation;
      const previous = await unwrap(db.from("integration_tasks").select("id,state,attempts")
        .eq("business_id", req.businessId).eq("kind", "dispatch_seed").eq("dedupe_key", key).maybeSingle());
      const payload = { fullImport: true, generation: c.generation };
      if (previous && ["failed", "succeeded"].includes(previous.state)) {
        await unwrap(db.from("integration_tasks").update({ state: "pending", attempts: 0, payload,
          lease_until: null, lease_token: null, last_error: null, next_attempt_at: new Date().toISOString() })
          .eq("business_id", req.businessId).eq("id", previous.id).eq("state", previous.state).eq("attempts", previous.attempts));
      } else await enqueue(req.businessId, "dispatch_seed", key, payload);
      res.status(202).json({ ok: true, queued: true, ...payload });
    }),
  );
  app.post(
    "/api/job-calendar/servicem8/sync",
    requireBusiness,
    admin,
    wrap(async (req, res) => {
      const c = await conn(req.businessId);
      if (!c) throw fail("Connect ServiceM8 first.", 409);
      const key = "dispatch-seed-v3:" + c.generation;
      const previous = await unwrap(db.from("integration_tasks").select("id,state,attempts").eq("business_id", req.businessId)
        .eq("kind", "dispatch_seed").eq("dedupe_key", key).maybeSingle());
      if (previous?.state === "succeeded") return res.json({ ok: true, skipped: true, seededAt: c.dispatch_seeded_at, seedVersion: "v3" });
      if (previous?.state === "failed") await unwrap(db.from("integration_tasks").update({ state: "pending", attempts: 0,
        lease_until: null, lease_token: null, last_error: null, next_attempt_at: new Date().toISOString() })
        .eq("id", previous.id).eq("state", "failed").eq("attempts", previous.attempts));
      else await enqueue(req.businessId, "dispatch_seed", key, { generation: c.generation, version: "v3" });
      res.status(202).json({ ok: true, queued: true, seedVersion: "v3" });
    }),
  );
  app.get(
    "/api/sales/servicem8/jobs",
    requireBusiness,
    wrap(async (req, res) => {
      const status = String(req.query.status || "");
      if (status !== "Completed") throw fail("Only the Completed ServiceM8 list is available here.", 400);
      const c = await conn(req.businessId);
      if (!c) throw fail("Connect ServiceM8 first.", 409);
      const rows = await listRemote(req.businessId, "/job.json?$filter=" + encodeURIComponent("status eq 'Completed'"), c.generation);
      const jobs = rows.filter(job => job.uuid && job.status === "Completed").slice(0, 1000).map(job => ({
        uuid: job.uuid,
        reference: job.generated_job_id || "",
        customer: job.company_name || job.company_contact_name || "ServiceM8 customer",
        description: job.job_description || job.job_name || "Completed job",
        address: job.job_address || "",
        completedAt: job.completion_date || job.edit_date || null,
        amount: Number.isFinite(Number(job.total_invoice_amount)) ? Number(job.total_invoice_amount) : null,
      }));
      res.json({ jobs });
    }),
  );
  app.post(
    "/api/servicem8/webhook/:token",
    wrap(async (req, res) => {
      if (!/^[A-Za-z0-9_-]{32,128}$/.test(req.params.token))
        throw fail("Unknown webhook.", 404);
      const c = await unwrap(
        db
          .from("servicem8_connections")
          .select("business_id")
          .eq("webhook_token_hash", SM.hash(req.params.token))
          .maybeSingle(),
      );
      if (!c) throw fail("Unknown webhook.", 404);
      if (req.rawBody?.length > 262144)
        throw fail("Webhook payload too large.", 413);
      if (req.body.mode === "subscribe") {
        if (
          typeof req.body.challenge !== "string" ||
          req.body.challenge.length > 1000
        )
          throw fail("Invalid challenge.");
        return res.type("text").send(req.body.challenge);
      }
      if (
        !["job", "jobpayment", "jobactivity", "jobmaterial"].includes(req.body.object) ||
        !Array.isArray(req.body.entry) ||
        req.body.entry.length !== 1
      )
        throw fail("Invalid webhook event.");
      const entry = req.body.entry[0];
      if (
        !SM.uuid(entry.uuid) ||
        typeof entry.time !== "string" ||
        entry.time.length > 60 ||
        !Array.isArray(entry.changed_fields) ||
        entry.changed_fields.some(
          (x) => typeof x !== "string" || x.length > 100,
        )
      )
        throw fail("Invalid webhook entry.");
      const normalized = {
        object: req.body.object,
        uuid: entry.uuid,
        time: entry.time,
        fields: [...entry.changed_fields].sort(),
      };
      await enqueue(
        c.business_id,
        "webhook",
        SM.hash(JSON.stringify(normalized)),
        normalized,
      );
      res.json({ received: true });
    }),
  );
  async function mapping(c, type, localId) {
    const { data, error } = await db
      .from("external_object_mappings")
      .upsert(
        {
          business_id: c.business_id,
          connection_generation: c.generation,
          object_type: type,
          local_id: String(localId),
          external_uuid: SM.stableUuid("turnkey", c.generation, type, localId),
        },
        {
          onConflict: "business_id,connection_generation,object_type,local_id",
          ignoreDuplicates: true,
        },
      );
    if (error) throw error;
    return unwrap(
      db
        .from("external_object_mappings")
        .select("*")
        .eq("business_id", c.business_id)
        .eq("connection_generation", c.generation)
        .eq("object_type", type)
        .eq("local_id", String(localId))
        .single(),
    );
  }
  async function ensure(c, type, id, body) {
    const map = await mapping(c, type, id);
    if (map.synced_at) return map;
    const path = "/" + type + "/" + map.external_uuid + ".json";
    try {
      await call(c.business_id, path, { generation: c.generation });
    } catch (e) {
      if (e.status !== 404) throw e;
      try {
        await call(c.business_id, "/" + type + ".json", {
          method: "POST",
          generation: c.generation,
          body: { ...body, uuid: map.external_uuid },
        });
      } catch (createError) {
        if (createError.status !== 409) throw createError;
        await call(c.business_id, path, { generation: c.generation });
      }
    }
    await unwrap(
      db
        .from("external_object_mappings")
        .update({ synced_at: new Date().toISOString() })
        .eq("business_id", c.business_id)
        .eq("connection_generation", c.generation)
        .eq("object_type", type)
        .eq("local_id", String(id)),
    );
    return map;
  }
  async function transfer(task) {
    const c = await conn(task.business_id);
    if (!c) throw fail("ServiceM8 disconnected.");
    const job = await unwrap(
      db
        .from("jobs")
        .select("*")
        .eq("business_id", task.business_id)
        .eq("id", task.payload.jobId)
        .single(),
    );
    const mode = task.payload.mode || "approved";
    if (!["quote", "approved"].includes(mode)) throw fail("Invalid handoff mode.");
    if (task.payload.generation && task.payload.generation !== c.generation)
      throw fail("ServiceM8 connection changed. Queue a new handoff.", 409);
    if (!job || !job.quote_id || (mode === "approved" && !["won", "scheduled", "completed", "paid"].includes(job.status)))
      throw fail("Only an approved, quoted sale can be transferred.");
    const q = await unwrap(
      db
        .from("quotes")
        .select("*")
        .eq("business_id", task.business_id)
        .eq("id", job.quote_id)
        .single(),
    );
    if (!q) throw fail("Quote not found.", 404);
    if (mode === "approved" && q.status !== "accepted") throw fail("The quote is not approved.");
    if (mode === "quote" && (q.status === "accepted" || ["cancelled", "completed", "paid"].includes(job.status)))
      throw fail("Draft handoff is obsolete. Use approved mode or review the opportunity.", 409);
    if (task.payload.quoteId && task.payload.quoteId !== q.id) throw fail("The linked quote changed.", 409);
    let versionQuery = db.from("quote_versions").select("*")
      .eq("business_id", task.business_id).eq("quote_id", q.id);
    if (mode === "approved") versionQuery = versionQuery.eq("snapshot->>accepted", "true");
    if (task.payload.versionId) versionQuery = versionQuery.eq("id", task.payload.versionId);
    const versions = await unwrap(versionQuery.order("created_at", { ascending: false })
      .order("id", { ascending: false }).limit(1));
    let version = versions[0];
    if (!version && mode === "approved" && task.payload.reviewLegacy === true) {
      const s = task.payload.snapshot;
      if (!s || s.provenance !== "legacy-reviewed" || s.quoteId !== q.id ||
          task.payload.quoteId !== q.id || task.payload.generation !== c.generation ||
          typeof s.reviewedBy !== "string" || !s.reviewedBy || !Number.isFinite(Date.parse(s.reviewedAt)) ||
          s.accepted !== undefined || Number(s.amount) !== Number(q.amount) ||
          s.customer?.id !== job.customer_id || s.customer?.business_id !== task.business_id ||
          s.business?.id !== task.business_id || !s.customer?.name || !s.business?.name ||
          (typeof job.details?.gstRegistered === "boolean"
            ? s.gstProvenance !== "saved-quote" || canonical(quoteDetails(s.details)) !== canonical(quoteDetails(job.details))
            : s.gstProvenance !== "explicit-review" || typeof s.details?.gstRegistered !== "boolean" ||
              canonical(quoteDetails(s.details)) !== canonical(quoteDetails({ ...job.details, gstRegistered: s.details.gstRegistered }))) ||
          contentFingerprint(s) !== task.payload.fingerprint ||
          SM.hash(canonical(s)) !== task.payload.snapshotHash)
        throw fail("Legacy review no longer matches the accepted quote. Review its current amount and services again.", 409);
      version = { snapshot: s, fingerprint: task.payload.fingerprint };
    }
    if (!version) throw fail("No immutable approved quote snapshot exists. Review this legacy quote before transferring.");
    if (mode === "quote" && (!task.payload.versionId || !task.payload.fingerprint || !task.payload.snapshot))
      throw fail("Draft handoff requires a queued immutable quote version.", 409);
    if (task.payload.snapshot && (version.fingerprint !== task.payload.fingerprint ||
        canonical(version.snapshot) !== canonical(task.payload.snapshot)))
      throw fail("Queued quote snapshot does not match its saved version.", 409);
    if (mode === "quote" && (!version.snapshot.customer?.id || !version.snapshot.customer?.name || !version.snapshot.business?.name))
      throw fail("This quote needs saved customer and business details before transfer.", 409);
    const snapshot = version.snapshot,
      customer = snapshot.customer || await unwrap(
        db
          .from("customers")
          .select("*")
          .eq("business_id", task.business_id)
          .eq("id", job.customer_id)
          .single(),
      );
    // Operational contacts use the current owned profile; quote/PDF pricing keeps
    // its immutable version. Correcting an email must not alter an accepted total.
    const contactCustomer = await unwrap(db.from("customers").select("*")
      .eq("business_id", task.business_id).eq("id", job.customer_id).maybeSingle());
    if (!contactCustomer?.name) throw fail("Customer contact profile is missing from this business.", 409);
    const lines = SM.approvedLines(snapshot, { mode });
    const fingerprint = contentFingerprint(snapshot);
    const jobMap = await mapping(c, "job", job.id);
    const priorFingerprint = jobMap.snapshot?.handoffFingerprint;
    const contentBasis = handoffContentBasis(snapshot);
    let priorBasis = jobMap.snapshot?.handoffContentBasis;
    if (priorFingerprint && !priorBasis) {
      const history = await unwrap(db.from("quote_versions").select("snapshot").eq("business_id", task.business_id)
        .eq("quote_id", q.id).order("created_at", { ascending: false }).limit(1000));
      const original = history.find(row => contentFingerprint(row.snapshot) === priorFingerprint);
      if (original) priorBasis = handoffContentBasis(original.snapshot);
    }
    if (priorFingerprint && priorFingerprint !== fingerprint && priorBasis !== contentBasis)
      throw fail("Quote content changed after transfer began. Reconcile the existing ServiceM8 quote before retrying.", 409);
    if (mode === "quote" && jobMap.synced_at && !priorFingerprint)
      throw fail("Existing legacy ServiceM8 job requires review before draft handoff.", 409);
    // An insert-only reservation fences different revisions across worker processes.
    // Task leases are per task, so they alone cannot serialize revisions of one job.
    await unwrap(db.from("external_object_mappings").upsert({ business_id: task.business_id,
      connection_generation: c.generation, object_type: "handoff_content", local_id: String(job.id),
      external_uuid: SM.stableUuid("turnkey", c.generation, "handoff_content", job.id),
      snapshot: { fingerprint, handoffContentBasis: contentBasis } },
      { onConflict: "business_id,connection_generation,object_type,local_id", ignoreDuplicates: true }));
    const reservation = await mapping(c, "handoff_content", job.id);
    if (reservation.snapshot?.fingerprint !== fingerprint &&
        !(priorFingerprint && priorBasis === contentBasis &&
          (!reservation.snapshot?.handoffContentBasis || reservation.snapshot.handoffContentBasis === contentBasis)))
      throw fail("Quote content changed after transfer began. Reconcile the existing ServiceM8 quote before retrying.", 409);
    await unwrap(db.from("external_object_mappings").update({ snapshot: { ...jobMap.snapshot,
      handoffFingerprint: fingerprint, handoffContentBasis: contentBasis, handoffMode: mode } })
      .eq("business_id", task.business_id).eq("connection_generation", c.generation)
      .eq("object_type", "job").eq("local_id", String(job.id)));
    const taxes = (
        await call(task.business_id, "/taxrate.json", {
          generation: c.generation,
        })
      ).data;
    const tax = (Array.isArray(taxes) ? taxes : []).find(
      (t) =>
        Number(t.active) !== 0 &&
        Number(t.amount) === (snapshot.details.gstRegistered ? 15 : 0),
    );
    if (!tax)
      throw fail(
        "Create a matching " +
          (snapshot.details.gstRegistered ? "15% GST" : "0%") +
          " tax rate in ServiceM8, then retry.",
      );
    const reference = "Q-" + q.id.slice(-6).toUpperCase();
    const legacyDescription = [
      "Quote " + reference,
      ...(snapshot.details.services || []).map((x) => `${x.label || x.svc}: ${x.qty}${x.svc === "custom" && x.pricingMode === "fixed" ? " " + (["item","hour","day"].includes(x.unit) ? x.unit : "item") : ""}`),
      snapshot.details.jobNotes || "",
      snapshot.details.salesNotes || "",
    ]
      .filter(Boolean)
      .join("\n");
    const description = quoteJobDescription(snapshot, lines);
    const resolveCompany = async (name, address) => resolveHandoffCompany({
      name, address, customer: contactCustomer,
      findByName: async (candidateName) => {
        const filter = `name eq '${String(candidateName).replace(/'/g, "''")}'`;
        const encoded = encodeURIComponent(filter).replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
        let rows;
        try { rows = (await call(task.business_id, `/company.json?$filter=${encoded}`, { generation: c.generation })).data; }
        catch (error) { if (error.status === 404) return []; throw error; }
        if (!Array.isArray(rows)) throw fail("ServiceM8 returned an invalid client list.", 502);
        return rows.filter(r => r && SM.uuid(r.uuid) && ![0, "0", false].includes(r.active) &&
          String(r.name || "").trim().toLowerCase() === candidateName.trim().toLowerCase());
      },
      mappedCustomer: async (uuid) => (await unwrap(db.from("external_object_mappings").select("local_id")
        .eq("business_id", task.business_id).eq("connection_generation", c.generation)
        .eq("object_type", "company").eq("external_uuid", uuid).maybeSingle()))?.local_id || null,
      contactsFor: async (uuid) => {
        const rows = (await call(task.business_id, `/companycontact.json?$filter=${encodeURIComponent(`company_uuid eq '${uuid}'`)}`, { generation: c.generation })).data;
        if (!Array.isArray(rows)) throw fail("ServiceM8 returned an invalid client contact list.", 502);
        return rows.filter(r => r.company_uuid === uuid && ![0, "0", false].includes(r.active));
      },
    });
    const companyCreator = async (args) => {
      const address = fullAddress(contactCustomer) || args.address || "";
      const name = args.name.slice(0, 100);
      const map = await mapping(c, "company", customer.id);
      if (map.synced_at) return { recordUuid: map.external_uuid };
      const deliver = async (choice) => {
        // Save the display label before remote writes so interrupted retries
        // and contact sync never rename a distinct client back to a collision.
        await unwrap(db.from("external_object_mappings").update({
          snapshot: { ...map.snapshot, companyDisplayName: choice.name },
          ...(choice.uuid ? { external_uuid: choice.uuid, synced_at: new Date().toISOString() } : {}),
        }).eq("business_id", task.business_id).eq("connection_generation", c.generation)
          .eq("object_type", "company").eq("local_id", String(customer.id)));
        if (choice.uuid) return { recordUuid: choice.uuid };
        const m = await ensure(c, "company", customer.id, { name: choice.name, address, billing_address: address });
        return { recordUuid: m.external_uuid };
      };
      const choice = await resolveCompany(name, address);
      try { return await deliver(choice); }
      catch (error) {
        if (error.status !== 400) throw error;
        // Resolve a create race using identity evidence, never the name alone.
        const recovered = await resolveCompany(name, address);
        if (!recovered.uuid && recovered.name === choice.name) throw error;
        return deliver(recovered);
      }
    };
    const jobCreator = async (args) => {
      const company = await mapping(c, "company", customer.id);
      const m = await ensure(c, "job", job.id, {
        status: mode === "quote" ? "Quote" : "Work Order",
        company_uuid: company.external_uuid,
        job_address: args.jobAddress || "",
        job_description: args.description,
      });
      return { recordUuid: m.external_uuid };
    };
    // The legacy decision engine catches errors. Retain the original adapter
    // failure so auth expiry/permissions still reach the worker's health status.
    let transferError;
    const preserveError = (fn) => async (...args) => {
      try { return await fn(...args); }
      catch (e) { transferError = e; throw e; }
    };
    const core = await performServiceM8Handoff({
      businessId: task.business_id,
      jobId: job.id,
      customer: contactCustomer,
      job: { address: fullAddress(contactCustomer), description },
      materials: [],
      deps: {
        // Generation-scoped mappings establish identity; legacy handoffs may refer to another account.
        getExistingHandoff: async () => null,
        getObjectMap: async (biz, type, id, remote) => {
          const m = await unwrap(
            db
              .from("external_object_mappings")
              .select("external_uuid,synced_at")
              .eq("business_id", biz)
              .eq("connection_generation", c.generation)
              .eq("object_type", remote)
              .eq("local_id", String(id))
              .maybeSingle(),
          );
          return m?.synced_at ? { sm8_uuid: m.external_uuid } : null;
        },
        saveObjectMap: async (row) =>
          await unwrap(
            db
              .from("servicem8_object_map")
              .upsert(row, {
                onConflict: "business_id,local_type,local_id,sm8_type",
              }),
          ),
        saveHandoff: async (row) =>
          await unwrap(
            db
              .from("servicem8_handoffs")
              .upsert(
                {
                  ...row,
                  last_error: row.last_error
                    ? "ServiceM8 transfer failed. Retry from Connections."
                    : null,
                  updated_at: new Date().toISOString(),
                },
                { onConflict: "business_id,job_id" },
              ),
          ),
        createCompany: preserveError(companyCreator),
        createJob: preserveError(jobCreator),
      },
    });
    if (core.status !== "synced")
      throw transferError || fail(
        "ServiceM8 customer/job transfer failed. Review connection permissions and retry.",
      );
    const remote = { external_uuid: core.jobUuid };
    const remotePath = "/job/" + remote.external_uuid + ".json";
    const remoteJob = (await call(task.business_id, remotePath, { generation: c.generation })).data;
    if (mode === "approved" && remoteJob.status === "Quote")
      await call(task.business_id, remotePath, { generation: c.generation, method: "POST", body: { status: "Work Order" } });
    else if (mode === "quote" && remoteJob.status !== "Quote")
      throw fail("ServiceM8 job has progressed beyond Quote. Review it in ServiceM8.", 409);
    if(remoteJob.company_uuid!==core.companyUuid) throw fail('ServiceM8 job belongs to a different customer. Review its mapping before retrying.',409);
    if(remoteJob.job_description===legacyDescription)
      await call(task.business_id,remotePath,{generation:c.generation,method:'POST',body:{job_description:description}});
    // Refresh OAuth once before overlapping lanes; each request still verifies generation.
    await credentials(task.business_id);
    const companyDisplayName = (await mapping(c, "company", customer.id)).snapshot?.companyDisplayName;
    await completeHandoffLanes([
    () => syncHandoffContacts({ companyUuid: core.companyUuid, jobUuid: core.jobUuid, customer: contactCustomer, companyName: companyDisplayName,
      request: (path, options = {}) => call(task.business_id, path, { ...options, generation: c.generation }),
      mapping: (type, localId) => mapping(c, type, localId),
      adopt: (type, localId, externalUuid) => unwrap(db.from("external_object_mappings")
        .update({ external_uuid: externalUuid }).eq("business_id", task.business_id)
        .eq("connection_generation", c.generation).eq("object_type", type).eq("local_id", String(localId))),
      markSynced: (type, localId) => unwrap(db.from("external_object_mappings")
        .update({ synced_at: new Date().toISOString() }).eq("business_id", task.business_id)
        .eq("connection_generation", c.generation).eq("object_type", type).eq("local_id", String(localId)))
    }),
    async () => { for (let i = 0; i < lines.length; i++)
      await ensure(c, "jobmaterial", q.id + ":" + i, {
        ...lines[i],
        job_uuid: remote.external_uuid,
        tax_rate_uuid: tax.uuid,
      });
    },
    () => applyLeadBadges({
      request:(path,opts={})=>call(task.business_id,path,{...opts,generation:c.generation}),
      listBadges:()=>listRemote(task.business_id,'/badge.json',c.generation),
      jobUuid:core.jobUuid,generation:c.generation,
      source:job.details?.source||contactCustomer.source,
    }),
    ]);
    const attachmentId = mode === "quote" ? q.id + ":quote:" + fingerprint : q.id;
    const attachment = await mapping(c, "attachment", attachmentId);
    if (!attachment.synced_at) {
      const business = snapshot.business || await unwrap(
        db
          .from("businesses")
          .select("name")
          .eq("id", task.business_id)
          .single(),
      );
      const pdf = SM.quotePdf({ reference, business, customer, snapshot, mode });
      await uploadQuoteAttachment({
        request: (path, opts = {}) => call(task.business_id, path, { ...opts, generation: c.generation }),
        uuid: attachment.external_uuid, jobUuid: remote.external_uuid,
        filename: reference + ".pdf", pdf,
      });
    }
    // A delivered ServiceM8 quote leaves the incoming-lead queue. This is a
    // pipeline milestone, not proof that ServiceM8 emailed the customer: do not
    // fabricate quoteSentAt or start TurnKey's customer-email follow-ups.
    if (mode === "quote") {
      const advanced = await unwrap(db.from("jobs").update({ status: "quoted" })
      .eq("business_id", task.business_id).eq("id", job.id)
      .eq("quote_id", q.id)
      .in("status", ["new", "contacted", "qualified", "quoting", "followup", "quoted"]).select("id"));
      if (advanced.length) await unwrap(db.from("quotes").update({ status: "sent" })
        .eq("business_id", task.business_id).eq("id", q.id).eq("status", "draft"));
    }
    // Renew delivery confirmation even when an unchanged PDF is reused.
      await unwrap(
        db
          .from("external_object_mappings")
          .update({ synced_at: new Date().toISOString() })
          .eq("business_id", task.business_id)
          .eq("connection_generation", c.generation)
          .eq("object_type", "attachment")
          .eq("local_id", attachmentId),
      );
    await refreshRemote(task.business_id, remote.external_uuid);

  }
  // Resource lists are fetched once per seed (plus pagination), never once per event.
  async function seedDispatch(task) {
    const businessId = task.business_id, c = await conn(businessId);
    if (!c || task.payload.generation !== c.generation) throw fail("ServiceM8 connection changed before dispatch import.", 409);
    const imported = await fullImportState(c);
    const fullImport = task.payload.fullImport === true || imported?.snapshot?.fullImport === true;
    const reconciliation = { warnings: [], skipped: 0 };
    let checkedAt = 0;
    const checkpoint = async (force = false) => {
      if (!force && Date.now() - checkedAt < 60000) return;
      const claimed = await unwrap(db.from("integration_tasks").update({ lease_until: new Date(Date.now() + 300000).toISOString() })
        .eq("id", task.id).eq("lease_token", task.lease_token).eq("state", "running").select("id"));
      if (!claimed.length) throw fail("Dispatch import lease changed. The current worker will retry.", 409);
      checkedAt = Date.now();
    };
    await checkpoint();
    const seedList = (business, path, generation) => listRemote(business, path, generation, checkpoint);
    // Webhooks are an optimization, not a prerequisite for snapshot import.
    // Import/reconciliation never registers subscriptions or writes upstream.
    try { await inspectWebhooks(businessId, c); }
    catch (error) {
      const snapshot = { checkedAt: new Date().toISOString(), inspectionError: safeError(error), subscriptions:
        ["job", "jobpayment", "jobactivity"].map(object => ({ object, active: false, unknown: true })) };
      await unwrap(db.from("external_object_mappings").upsert({ business_id: businessId, connection_generation: c.generation,
        object_type: "webhook_status", local_id: "servicem8:webhooks", external_uuid: c.generation, snapshot,
        synced_at: snapshot.checkedAt }, { onConflict: "business_id,connection_generation,object_type,local_id" }));
    }
    const vendor = serviceM8Record((await call(businessId, "/vendor.json", { generation: c.generation })).data);
    const timeZone = vendor?.timezone_name || "UTC";
    const activities = await seedList(businessId, "/jobactivity.json?$filter=" + encodeURIComponent("activity_was_scheduled eq 1"), c.generation);
    const jobs = await seedList(businessId, "/job.json", c.generation);
    // Optional OAuth resources may be unavailable. Only 403/404 are optional;
    // rate limiting and transient failures must fail the task for durable retry.
    const staff = await serviceM8OptionalList(seedList, businessId, "staff", "", c.generation);
    const companies = await serviceM8OptionalList(seedList, businessId, "company", "", c.generation);
    const contacts = await serviceM8OptionalList(seedList, businessId, "companycontact", "active eq 1", c.generation);
    const materials = await serviceM8OptionalList(seedList, businessId, "jobmaterial", "active eq 1", c.generation);
    const grouped = (rows, key) => {
      const groups = new Map();
      for (const row of rows) {
        if (!groups.has(row[key])) groups.set(row[key], []);
        groups.get(row[key]).push(row);
      }
      return groups;
    };
    const cache = { vendor, company: new Map(companies.map(row => [row.uuid, row])),
      staff: new Map(staff.map(row => [row.uuid, row])), contacts: grouped(contacts, "company_uuid"), materials: grouped(materials, "job_uuid") };
    for (const row of staff) {
      await checkpoint();
      if (!SM.uuid(row.uuid)) continue;
      await unwrap(db.from("external_object_mappings").upsert({ business_id: businessId, connection_generation: c.generation,
        object_type: "staff", local_id: "servicem8:" + row.uuid, external_uuid: row.uuid,
        snapshot: { ...(row.active!=null?{active:row.active}:{}), ...(row.hide_from_schedule!=null?{hideFromSchedule:row.hide_from_schedule}:{}), name: [row.first, row.last].filter(Boolean).join(" ").trim().slice(0, 160), email: String(row.email || "").slice(0, 254) },
        synced_at: new Date().toISOString() }, { onConflict: "business_id,connection_generation,object_type,local_id" }));
    }
    const byJob = grouped(activities, "job_uuid");
    const syncJobEvents = async (job) => {
      await clearResumedSummary(businessId, c, job);
      const activeIds = await persistDispatch(businessId, c, job, byJob.get(job.uuid) || [], timeZone, cache, checkpoint);
      const previous = await unwrap(db.from("calendar_events").select("external_id,details").eq("business_id", businessId)
        .eq("source", "servicem8").filter("details->>jobUuid", "eq", job.uuid));
      for (const event of previous || []) {
        await checkpoint();
        if (job.status === "Completed") {
          await unwrap(db.from("calendar_events")
            .update({ details: { ...(event.details || {}), status: "Completed",
              pricing: serviceM8PricingSnapshot(job, cache.materials.get(job.uuid) || [], { currency: vendor?.currency }) } }).eq("business_id", businessId)
            .eq("source", "servicem8").eq("external_id", event.external_id));
        } else if (["Work Order", "Quote", "Unsuccessful", "Cancelled", "Canceled"].includes(job.status) &&
            event.details?.status !== "Completed" && !activeIds.has(event.external_id)) {
          // This job was explicitly returned and the full schedule list was
          // fetched successfully. Never infer cancellation from absent jobs.
          await unwrap(db.rpc("sync_servicem8_dispatch_event", { p_business_id: businessId, p_external_id: event.external_id, p_event: null }));
        }
      }
    };
    // Upcoming bookings first. The full pass below walks every job and takes many minutes; a restart part-way
    // (a deploy) used to leave the calendar's coming days stale for as long as restarts kept happening.
    // Jobs with a booking from yesterday onward are written before anything else, so the days people book
    // against are right within the first minute of any run.
    const upcomingDone = new Set();
    const fromDay = new Date(Date.now() - 36 * 3600000).toISOString().slice(0, 10);
    const upcomingJobs = new Set(activities.filter(a => String(a.start_date || "").slice(0, 10) >= fromDay).map(a => a.job_uuid));
    for (const job of jobs) {
      if (!SM.uuid(job.uuid) || !upcomingJobs.has(job.uuid)) continue;
      await checkpoint();
      await syncJobEvents(job);
      upcomingDone.add(job.uuid);
    }
    // Local profiles/pricing must not wait behind historical event writes.
    const linked = await reconcileJobs(businessId, c, jobs, checkpoint, { byJob, timeZone, cache, fullImport, reconciliation });
    for (const job of jobs) {
      await checkpoint();
      if (!SM.uuid(job.uuid) || upcomingDone.has(job.uuid)) continue;
      await syncJobEvents(job);
    }

    await checkpoint(true);
    // All event, directory and reconciliation writes must succeed before stamping.
    const saved = await unwrap(db.from("servicem8_connections").update({ last_sync_at: new Date().toISOString(),
      dispatch_seeded_at: c.dispatch_seeded_at || new Date().toISOString(), last_error: null }).eq("business_id", businessId).eq("generation", c.generation).select("business_id"));
    if (!saved.length) throw fail("ServiceM8 connection changed before dispatch import was saved.", 409);
    if (fullImport) await unwrap(db.from("external_object_mappings").upsert({ business_id: businessId,
      connection_generation: c.generation, object_type: "full_import", local_id: "servicem8:full-import", external_uuid: c.generation,
      snapshot: { fullImport: true, completedAt: new Date().toISOString(), linked: linked.size,
        skipped: reconciliation.skipped, warnings: reconciliation.warnings }, synced_at: new Date().toISOString() },
      { onConflict: "business_id,connection_generation,object_type,local_id" }));
  }
  async function reconcileJobs(businessId, c, remoteJobs, checkpoint, { byJob, timeZone, cache, allowReferences = true, syncStatuses = true,
    fullImport = false, reconciliation = { warnings: [], skipped: 0 } }) {
    const [current, legacy, handoffs, records, batches, localJobs, customers] = await Promise.all([
      allRows(db, "external_object_mappings", businessId, "*", "external_uuid"), allRows(db, "servicem8_object_map", businessId),
      allRows(db, "servicem8_handoffs", businessId), allRows(db, "import_records", businessId),
      allRows(db, "import_batches", businessId), allRows(db, "jobs", businessId), allRows(db, "customers", businessId),
    ]);
    const locals = new Map(localJobs.map(job => [job.id, job])), candidates = new Map(), reverse = new Map(), blocked = new Map();
    const eligible = job => SM.uuid(job.uuid) && ["Quote", "Work Order", "Completed", "Unsuccessful"].includes(job.status) &&
      (job.active == null || [1, "1", true].includes(job.active));
    const skip = (job, reason) => {
      if (!fullImport) return;
      reconciliation.skipped++;
      if (reconciliation.warnings.length < 1000) reconciliation.warnings.push({ jobUuid: job.uuid || null, reason });
    };
    const add = (external, local, snapshot) => {
      if (!SM.uuid(external) || !SM.uuid(local)) return;
      if (!locals.has(local)) { blocked.set(external, "Existing job link points outside this business or to a missing job."); return; }
      const targets = candidates.get(external) || new Map();
      targets.set(local, snapshot || targets.get(local) || {}); candidates.set(external, targets);
      const sources = reverse.get(local) || new Set(); sources.add(external); reverse.set(local, sources);
    };
    for (const row of current) if (row.connection_generation === c.generation && row.object_type === "job") add(row.external_uuid, row.local_id, row.snapshot);
    for (const row of legacy) if (row.local_type === "job" && row.sm8_type === "job") add(row.sm8_uuid, row.local_id);
    for (const row of handoffs) if (row.status === "synced") add(row.sm8_job_uuid, row.job_id);
    const serviceM8Batches = new Set(batches.filter(row => row.source === "servicem8").map(row => row.id));
    const references = new Map();
    for (const job of remoteJobs) {
      const ref = String(job.generated_job_id || "").trim();
      if (ref) references.set(ref, [...(references.get(ref) || []), job.uuid]);
    }
    for (const row of records) {
      if (!allowReferences || row.entity_type !== "job" || !serviceM8Batches.has(row.batch_id) || !row.dedupe_key?.startsWith("servicem8:")) continue;
      const matches = references.get(row.dedupe_key.slice("servicem8:".length));
      if (matches?.length === 1) add(matches[0], row.entity_id);
      else if (fullImport && matches?.length > 1) for (const uuid of matches)
        blocked.set(uuid, "Multiple ServiceM8 jobs share an imported reference; no match was chosen.");
    }
    const profileMatches = new Map(), detailByJob = new Map(), explicitlyLinked = new Set(reverse.keys());
    for (const job of remoteJobs) {
      await checkpoint();
      const booking = serviceM8Booking(byJob.get(job.uuid) || [], timeZone);
      if (!(fullImport ? eligible(job) : ((job.status === "Work Order" && (job.active == null || Number(job.active) === 1) && booking) || job.status === "Completed")) || candidates.has(job.uuid) || blocked.has(job.uuid)) continue;
      const details = await serviceM8DispatchDetails({ call, listRemote, businessId, job,
        activity: (byJob.get(job.uuid) || []).find(row => row.uuid === booking?.activityUuid) || {}, generation: c.generation, cache });
      detailByJob.set(job.uuid, details);
      const companyIds = new Set(current.filter(row => row.connection_generation === c.generation && row.object_type === "company" && row.external_uuid === job.company_uuid).map(row => row.local_id));
      for (const row of legacy) if (row.local_type === "customer" && row.sm8_type === "company" && row.sm8_uuid === job.company_uuid) companyIds.add(row.local_id);
      const profiles = strictDispatchProfiles(details, customers).filter(row => (!companyIds.size || companyIds.has(row.id)) &&
        !current.some(mapping => mapping.connection_generation === c.generation && mapping.object_type === "company" &&
          mapping.local_id === row.id && mapping.external_uuid !== job.company_uuid));
      if (profiles.length > 1) { blocked.set(job.uuid, "Multiple customer profiles match; review the exact customer links."); continue; }
      if (profiles.length !== 1) continue;
      profileMatches.set(job.uuid, profiles[0]);
      const jobs = localJobs.filter(local => local.customer_id === profiles[0].id &&
        ["new", "quoted", "followup", "won", "scheduled"].includes(local.status) &&
        normalizeDispatchAddress(local.details?.address || profiles[0].address) === normalizeDispatchAddress(details.address) &&
        !explicitlyLinked.has(local.id));
      if (jobs.length > 1) { blocked.set(job.uuid, "Multiple local jobs match; review the exact job links."); continue; }
      if (jobs.length === 1) add(job.uuid, jobs[0].id);
    }
    const linked = new Map();
    for (const job of remoteJobs) {
      await checkpoint();
      if (fullImport && !eligible(job)) { skip(job, "Inactive job, unsupported status or invalid ServiceM8 UUID."); continue; }
      if (!SM.uuid(job.uuid) || blocked.has(job.uuid)) { if (blocked.has(job.uuid)) skip(job, blocked.get(job.uuid)); continue; }
      const matches = candidates.get(job.uuid);
      if (matches && (matches.size !== 1 || reverse.get([...matches.keys()][0])?.size !== 1)) { skip(job, "Conflicting job identities; no match was chosen."); continue; }
      let [localId, snapshot] = matches ? [...matches][0] : [null, {}];
      const booking = serviceM8Booking(byJob.get(job.uuid) || [], timeZone);
      const booked = job.status === "Work Order" && (job.active == null || Number(job.active) === 1) && booking;
      if (!localId && !booked && !fullImport) continue;
      if (booked || fullImport) {
        const details = detailByJob.get(job.uuid) || await serviceM8DispatchDetails({ call, listRemote, businessId, job,
          activity: (byJob.get(job.uuid) || []).find(row => row.uuid === booking?.activityUuid) || {}, generation: c.generation, cache });
        const local = localId ? locals.get(localId) : null;
        let customerId;
        try { customerId = await ensureDispatchCustomer(businessId, c, job, details, local, current, legacy, profileMatches.get(job.uuid)); }
        catch (error) {
          if (!fullImport || error.status !== 409) throw error;
          skip(job, error.publicMessage); continue;
        }
        if (!localId) {
          localId = SM.stableUuid("servicem8-inbound-job", businessId, c.generation, job.uuid);
          const names = details.lineItems.length ? details.lineItems : details.services.map(name => ({ name, quantity: "1" }));
          await unwrap(db.from("jobs").upsert({ id: localId, business_id: businessId, customer_id: customerId,
            status: booked ? "scheduled" : ({ Quote: "quoted", "Work Order": "won", Completed: "completed", Unsuccessful: "cancelled" })[job.status],
            scheduled_date: booked ? serviceM8BookingDate(booking) : null,
            details: { importedFrom: "servicem8", serviceM8JobUuid: job.uuid, serviceM8Status: job.status, serviceM8Booking: booking,
              assignedStaffIds: booking?.assignedStaffIds || [], services: [], requestedServices: names.map(item => ({ name: item.name, service_id: null })),
              ...(serviceM8WallClock(job.date, timeZone) ? { createdAt: serviceM8WallClock(job.date, timeZone).toISOString() } : {}),
              serviceM8LineItems: details.serviceM8LineItems,
              jobNotes: String(job.job_description || "").slice(0, 4000), name: details.personName, address: details.address } },
            { onConflict: "id", ignoreDuplicates: true }));
          const created = await unwrap(db.from("jobs").select("id,customer_id,details").eq("business_id", businessId).eq("id", localId).maybeSingle());
          if (!created || created.details?.serviceM8JobUuid !== job.uuid) throw fail("ServiceM8 job identity conflicts with an existing local record.", 409);
        } else if (!local.customer_id) {
          await unwrap(db.from("jobs").update({ customer_id: customerId }).eq("business_id", businessId).eq("id", localId).is("customer_id", null));
        }
      }
      if (!localId) continue;
      if (fullImport) {
        // Reserve immutable identity before touching status/pricing. DB uniqueness
        // arbitrates concurrent workers; retries reuse the same deterministic IDs.
        const { error } = await db.from("external_object_mappings").upsert({ business_id: businessId,
          connection_generation: c.generation, object_type: "job", local_id: localId, external_uuid: job.uuid, snapshot },
          { onConflict: "business_id,connection_generation,object_type,local_id", ignoreDuplicates: true });
        if (error && error.code !== "23505") throw error;
        const reserved = await unwrap(db.from("external_object_mappings").select("external_uuid,local_id")
          .eq("business_id", businessId).eq("connection_generation", c.generation).eq("object_type", "job").eq("local_id", localId).maybeSingle());
        if (!reserved || reserved.external_uuid !== job.uuid) { skip(job, "Concurrent job link conflicts; review the exact mapping."); continue; }
      }
      if (syncStatuses) await unwrap(db.rpc("sync_servicem8_job_state", { p_business_id: businessId, p_job_id: localId,
        p_status: String(job.status || "Unknown"), p_booking: job.status === "Completed" ? snapshot.booking || null : booking,
        p_schedule_permission_missing: job.status === "Completed" }));
      const profile = detailByJob.get(job.uuid) || await serviceM8DispatchDetails({ call, listRemote, businessId, job,
        activity: {}, generation: c.generation, cache });
      await saveServiceM8Pricing(businessId, localId, profile.pricing);
      const mapping = { business_id: businessId, connection_generation: c.generation, object_type: "job", local_id: localId,
        external_uuid: job.uuid, snapshot: { ...snapshot, profile, serviceM8LineItems: profile.serviceM8LineItems,
          status: job.status, completed: job.status === "Completed",
          booking: job.status === "Completed" ? snapshot.booking || null : booking }, synced_at: new Date().toISOString() };
      // Existing identity is immutable: a concurrent exact link must win over creation.
      await unwrap(db.from("external_object_mappings").upsert(mapping,
        { onConflict: "business_id,connection_generation,object_type,local_id" }));
      linked.set(job.uuid, mapping);
    }
    return linked;
  }
  function serviceM8Booking(activities, timeZone) {
    const valid = activities.filter(a => [1, "1", true].includes(a.activity_was_scheduled) &&
      (a.active == null || [1, "1", true].includes(a.active))).map(a => ({ activity: a,
        start: serviceM8WallClock(a.start_date, timeZone), end: serviceM8WallClock(a.end_date, timeZone) }))
      .filter(row => row.start && row.end && row.end > row.start && row.end - row.start <= 86400000).sort((a, b) => a.start - b.start);
    const selected = valid.find(row => +row.end > Date.now()) || valid.at(-1);
    if (!selected) return null;
    return { activityUuid: selected.activity.uuid, jobUuid: selected.activity.job_uuid, startAt: selected.start.toISOString(),
      endAt: selected.end.toISOString(), timeZone, source: "servicem8",
      assignedStaffIds: [...new Set(valid.map(row => row.activity.staff_uuid).filter(SM.uuid))].map(uuid => "servicem8:" + uuid) };
  }
  const serviceM8BookingDate = booking => {
    const parts = zoneParts(new Date(booking.startAt), booking.timeZone);
    return `${parts.year}-${parts.month}-${parts.day}`;
  };
  const normalizeDispatchAddress = value => {
    const aliases = { rd: "road", st: "street", ave: "avenue", av: "avenue", dr: "drive", cres: "crescent", cr: "crescent",
      pl: "place", ln: "lane", tce: "terrace", ct: "court", hwy: "highway", pde: "parade", cl: "close" };
    const normalized = String(value || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}/]+/gu, " ").trim()
      .split(/\s+/).map(word => aliases[word] || word).join(" ");
    const match = /^(\d+[a-z]?(?:\/\d+[a-z]?)?) (.+?) (road|street|avenue|drive|crescent|place|lane|terrace|court|highway|parade|close|way|grove|rise|boulevard)\b/.exec(normalized);
    return match ? `${match[1]} ${match[2]} ${match[3]}` : "";
  };
  function strictDispatchProfiles(details, customers) {
    const email = value => String(value || "").trim().toLowerCase();
    const phone = value => String(value || "").replace(/\D/g, "").replace(/^00/, "");
    const address = normalizeDispatchAddress(details.address), remoteEmail = email(details.email), remotePhone = phone(details.phone);
    if (!address || (!remoteEmail && remotePhone.length < 7)) return [];
    return customers.filter(row => {
      if (normalizeDispatchAddress(row.address) !== address) return false;
      const localEmail = email(row.email), localPhone = phone(row.phone);
      const agrees = (remoteEmail && remoteEmail === localEmail) || (remotePhone.length >= 7 && remotePhone === localPhone);
      return agrees && !(remoteEmail && localEmail && remoteEmail !== localEmail) &&
        !(remotePhone.length >= 7 && localPhone.length >= 7 && remotePhone !== localPhone);
    });
  }
  async function ensureDispatchCustomer(businessId, c, job, details, local, current, legacy, profileMatch) {
    const get = id => unwrap(db.from("customers").select("*").eq("business_id", businessId).eq("id", id).maybeSingle());
    const repair = async row => {
      const patch=missingServiceM8CustomerFields(row,details);
      if(!Object.keys(patch).length)return;
      let query=db.from('customers').update(patch).eq('business_id',businessId).eq('id',row.id);
      // Only fill values which are still exactly what was read; an edit made
      // while ServiceM8 is responding wins over the background repair.
      for(const key of Object.keys(patch))query=row[key]==null?query.is(key,null):query.eq(key,row[key]);
      await unwrap(query);
    };
    if (local?.customer_id) {
      const row=await get(local.customer_id);
      if (!row) throw fail("Linked ServiceM8 customer is missing from this business.", 409);
      await repair(row);
      return local.customer_id;
    }
    const ids = new Set(current.filter(row => row.connection_generation === c.generation && row.object_type === "company" && row.external_uuid === job.company_uuid).map(row => row.local_id));
    for (const row of legacy) if (row.local_type === "customer" && row.sm8_type === "company" && row.sm8_uuid === job.company_uuid) ids.add(row.local_id);
    if (ids.size > 1) throw fail("ServiceM8 company has conflicting customer links. Review the exact mappings.", 409);
    let customerId = [...ids][0];
    if (customerId) {
      const row=await get(customerId);
      if (!row) throw fail("ServiceM8 customer mapping points outside this business or to a missing profile.", 409);
      await repair(row);
      return customerId;
    }
    if (profileMatch) {customerId = profileMatch.id;await repair(profileMatch);}
    else customerId = SM.stableUuid("servicem8-inbound-customer", businessId, c.generation, SM.uuid(job.company_uuid) ? job.company_uuid : job.uuid);
    if (!profileMatch) await unwrap(db.from("customers").upsert({ id: customerId, business_id: businessId, name: details.personName,
      email: details.email || null, phone: details.phone || null, address: details.address || null, source: "servicem8" }, { onConflict: "id", ignoreDuplicates: true }));
    if (!await get(customerId)) throw fail("ServiceM8 customer identity conflicts with an existing record.", 409);
    if (SM.uuid(job.company_uuid)) await unwrap(db.from("external_object_mappings").upsert({ business_id: businessId,
      connection_generation: c.generation, object_type: "company", local_id: customerId, external_uuid: job.company_uuid,
      snapshot: { name: details.companyName }, synced_at: new Date().toISOString() },
      { onConflict: "business_id,connection_generation,object_type,local_id" }));
    return customerId;
  }
  async function clearResumedSummary(businessId, c, job) {
    const id = job.uuid;
    const clearCompleted = ["Work Order", "Quote", "Unsuccessful", "Cancelled", "Canceled"].includes(job.status);
    if (clearCompleted) {
      const removed = await unwrap(db.from("external_object_mappings").delete().eq("business_id", businessId)
        .eq("connection_generation", c.generation).eq("object_type", "completed_job").eq("external_uuid", id).select("external_uuid"));
      const summary = await unwrap(db.from("calendar_events").select("external_id").eq("business_id", businessId)
        .eq("source", "servicem8").eq("external_id", "completed:" + id).maybeSingle());
      if (removed?.length || summary) await unwrap(db.rpc("sync_servicem8_dispatch_event", {
        p_business_id: businessId, p_external_id: "completed:" + id, p_event: null,
      }));
    }
    return clearCompleted;
  }
  async function saveServiceM8Pricing(businessId, localId, pricing) {
    if (!SM.uuid(localId)) return;
    // Optimistic compare-and-swap keeps concurrent browser notes/quote edits.
    // Only the backend-owned display key is added; original services/total and
    // accepted quote/version rows are never rewritten by pricing sync.
    for (let attempt = 0; attempt < 3; attempt++) {
      const row = await unwrap(db.from("jobs").select("id,details,updated_at").eq("business_id", businessId).eq("id", localId).maybeSingle());
      if (!row) return;
      let update = db.from("jobs").update({ details: { ...(row.details || {}), serviceM8Pricing: pricing } })
        .eq("business_id", businessId).eq("id", localId);
      if (row.updated_at) update = update.eq("updated_at", row.updated_at);
      const saved = await unwrap(update.select("id"));
      if (saved.length) return;
    }
    throw fail("Job changed while ServiceM8 prices were being saved. Background sync will retry.", 409);
  }
  async function persistDispatch(businessId, c, job, activities, timeZone, cache, checkpoint = async () => {}, refresh) {
    const completed = job.status === "Completed";
    if (!completed && (job.status !== "Work Order" || (job.active != null && Number(job.active) !== 1))) return new Set();
    const saved = new Set(), lookups = new Map();
    const memo = (key, read) => {
      if (!lookups.has(key)) lookups.set(key, read());
      return lookups.get(key);
    };
    const detailCall = (business, path, options) => memo(path, () => call(business, path, options));
    const detailList = (business, path, generation) => refresh && path.startsWith("/jobmaterial.json")
      ? Promise.resolve(refresh.materials) : memo(path, () => listRemote(business, path, generation));
    for (const activity of activities) {
      if (!SM.uuid(activity.uuid) || !["1", 1, true].includes(activity.activity_was_scheduled)) continue;
      if (!completed && activity.active != null && !["1", 1, true].includes(activity.active)) continue;
      const start = serviceM8WallClock(activity.start_date, timeZone), end = serviceM8WallClock(activity.end_date, timeZone);
      if (!start || !end || end <= start || end - start > 86400000) continue;
      await save(activity, start, end, activity.uuid, "jobactivity");
    }
    if (completed && !saved.size) {
      // Archive records without a booking still belong in Completed. Do not
      // invent a historical booking date; use a valid completion/edit instant.
      const parse = value => serviceM8WallClock(/^\d{4}-\d{2}-\d{2}$/.test(String(value || "")) ? value + " 00:00:00" : value, timeZone);
      const start = parse(job.completion_date) || parse(job.edit_date);
      const details = await serviceM8DispatchDetails({ call: detailCall, listRemote: detailList, businessId, job, activity: {}, generation: c.generation, cache, vendor: refresh?.vendor });
      await unwrap(db.from("external_object_mappings").upsert({ business_id: businessId, connection_generation: c.generation,
        object_type: "completed_job", local_id: "servicem8:" + job.uuid, external_uuid: job.uuid,
        snapshot: { ...details, source: "completed_summary", completedAt: start?.toISOString() || null }, synced_at: new Date().toISOString() },
        { onConflict: "business_id,connection_generation,object_type,local_id" }));
      if (start) await save({}, start, new Date(+start + 60000), "completed:" + job.uuid, "completed_summary", details);
    }
    return saved;
    async function save(activity, start, end, externalId, source, cachedDetails) {
      await checkpoint();
      const details = cachedDetails || await serviceM8DispatchDetails({ call: detailCall, listRemote: detailList, businessId, job, activity, generation: c.generation, cache, vendor: refresh?.vendor });
      details.source = source;
      const title = [details.personName, job.job_description || job.job_name].filter(Boolean).join(" · ");
      await unwrap(db.rpc("sync_servicem8_dispatch_event", { p_business_id: businessId, p_external_id: externalId,
        p_event: { title: title.slice(0, 200), start_time: start?.toISOString() || null, end_time: end?.toISOString() || null,
          notes: [details.address, `ServiceM8 job ${job.uuid}`].filter(Boolean).join("\n").slice(0, 2000), details } }));
      saved.add(externalId);
    }
  }
  async function refreshRemote(businessId, id, { allowUnmappedDispatch = false } = {}) {
    if (!SM.uuid(id)) throw fail("Invalid remote reference.");
    const c = await conn(businessId);
    if (!c) throw fail("ServiceM8 disconnected.");
    let map = await unwrap(
      db
        .from("external_object_mappings")
        .select("*")
        .eq("business_id", businessId)
        .eq("connection_generation", c.generation)
        .eq("object_type", "job")
        .eq("external_uuid", id)
        .maybeSingle(),
    );
    if (!map && !allowUnmappedDispatch) return;
    const job = serviceM8Record((await call(businessId, "/job/" + id + ".json", { generation: c.generation })).data) || {};
    job.uuid = job.uuid || id;
    const clearCompleted = await clearResumedSummary(businessId, c, job);
    let dispatchActivities = [], dispatchPermissionMissing = false, timeZone = "UTC";
    try {
      dispatchActivities = await listRemote(businessId, "/jobactivity.json?$filter=" + encodeURIComponent(
        "job_uuid eq '" + id + "' and activity_was_scheduled eq 1"), c.generation);
    } catch (error) {
      if (error.status !== 403) throw error;
      dispatchPermissionMissing = true;
    }
    const materials = await serviceM8OptionalList(listRemote, businessId, "jobmaterial", `job_uuid eq '${id}' and active eq 1`, c.generation);
    let vendor = null;
    if (!dispatchPermissionMissing || job.status === "Completed") {
      const needsDispatch = dispatchActivities.length || (job.status === "Completed" && (job.completion_date || job.edit_date));
      vendor = needsDispatch ? serviceM8Record((await call(businessId, "/vendor.json", { generation: c.generation })).data) : null;
      timeZone = vendor?.timezone_name || "UTC";
      const activeIds = await persistDispatch(businessId, c, job, dispatchActivities, timeZone, undefined, undefined, { materials, vendor });
      const existing = await unwrap(db.from("calendar_events").select("external_id,details").eq("business_id", businessId)
        .eq("source", "servicem8").filter("details->>jobUuid", "eq", id));
      for (const event of existing || []) {
        if (clearCompleted && event.external_id === "completed:" + id) continue;
        if (job.status === "Completed") {
          await unwrap(db.from("calendar_events").update({ details: { ...(event.details || {}), status: "Completed", pricing: serviceM8PricingSnapshot(job, materials, { currency: vendor?.currency }) } })
            .eq("business_id", businessId).eq("source", "servicem8").eq("external_id", event.external_id));
        } else if (event.details?.status !== "Completed" && !activeIds.has(event.external_id)) {
          await unwrap(db.rpc("sync_servicem8_dispatch_event", { p_business_id: businessId, p_external_id: event.external_id, p_event: null }));
        }
      }
    }
    if (!map && allowUnmappedDispatch && job.status === "Work Order" && !dispatchPermissionMissing) {
      const links = await reconcileJobs(businessId, c, [job], async () => {}, {
        byJob: new Map([[job.uuid, dispatchActivities]]), timeZone, allowReferences: false, syncStatuses: false,
      });
      map = links.get(job.uuid) || null;
    }
    if (!map) return;
    const pricing = serviceM8PricingSnapshot(job, materials, { currency: vendor?.currency });
    await saveServiceM8Pricing(businessId, map.local_id, pricing);
    let booking = null;
    let schedulePermissionMissing = dispatchPermissionMissing;
    try {
      if (dispatchPermissionMissing) throw { status: 403 };
      booking = serviceM8Booking(dispatchActivities, timeZone);
    } catch (e) {
      // Existing OAuth authorizations predate read_schedule. Keep job-status
      // sync working if a connection lacks permission or a schedule response
      // is temporarily unavailable. Booking data is optional to status sync.
      if (e.status === 403) {
        schedulePermissionMissing = true;
        // Do not erase a known booking or demote a scheduled TurnKey job
        // merely because this ServiceM8 authorization cannot read schedules.
        booking = map.snapshot?.booking || null;
      }
      else console.warn('[ServiceM8] schedule read failed', { businessId, error: safeError(e) });
    }
    let paymentTotal = null;
    try {
      const payments = await listRemote(
        businessId,
        "/jobpayment.json?$filter=" +
          encodeURIComponent("job_uuid eq '" + id + "' and active eq 1"),
        c.generation,
      );
      paymentTotal = payments.reduce((s, x) => s + (Number(x.amount) || 0), 0);
    } catch (e) {
      if (e.status !== 403) throw e;
    }
    const snapshot = {
      ...(map.snapshot || {}),
      pricing,
      status: job.status,
      booking,
      schedulePermissionMissing,
      completed: job.status === "Completed",
      active: job.active == null ? null : Number(job.active) === 1,
      invoiceSent: Number(job.invoice_sent) === 1,
      paymentReceived: Number(job.payment_received) === 1,
      invoicedTotal:
        Number(job.invoice_sent) === 1 &&
        Number.isFinite(Number(job.total_invoice_amount))
          ? Number(job.total_invoice_amount)
          : null,
      collectedTotal: paymentTotal,
    };
    await unwrap(
      db
        .from("external_object_mappings")
        .update({ snapshot, synced_at: new Date().toISOString() })
        .eq("business_id", businessId)
        .eq("connection_generation", c.generation)
        .eq("object_type", "job")
        .eq("external_uuid", id),
    );
    await unwrap(db.rpc("sync_servicem8_job_state", {
      p_business_id: businessId,
      p_job_id: map.local_id,
      p_status: String(job.status || "Unknown"),
      p_booking: booking,
      p_schedule_permission_missing: schedulePermissionMissing || (job.status === "Completed" && !booking),
    }));
    await unwrap(
      db
        .from("servicem8_connections")
        .update({ last_sync_at: new Date().toISOString(), last_error: null })
        .eq("business_id", businessId)
        .eq("generation", c.generation),
    );
  }
  async function listRemote(businessId, path, generation, beforePage) {
    const separator = path.includes("?") ? "&" : "?";
    let list = [],
      next = path + separator + "cursor=-1";
    const seen = new Set();
    for (let page = 0; page < 1000; page++) {
      if (beforePage) await beforePage();
      const { data, nextCursor } = await call(businessId, next, { generation });
      if (!Array.isArray(data))
        throw fail("ServiceM8 returned an unexpected list.");
      list.push(...data);
      if (!nextCursor) return list;
      if (seen.has(nextCursor)) throw fail("ServiceM8 repeated a pagination cursor.");
      seen.add(nextCursor);
      next = path + separator + "cursor=" + encodeURIComponent(nextCursor);
    }
    throw fail("ServiceM8 pagination exceeded the safe processing limit.");
  }
  const reconciliationIntervalMs = 15 * 60000;
  let scheduling = false;
  async function scheduleReconciliation() {
    if (scheduling) return;
    scheduling = true;
    try {
      for (let offset = 0; ; offset += 1000) {
        const connections = await unwrap(db.from("servicem8_connections").select("*").order("business_id").range(offset, offset + 999));
        for (const c of connections) {
          if (!connectionHealth(c).credentialsReady) continue;
          const key = "dispatch-reconcile-v3:" + c.generation;
          const previous = await unwrap(db.from("integration_tasks").select("id,state,attempts,next_attempt_at,lease_until")
            .eq("business_id", c.business_id).eq("kind", "dispatch_seed").eq("dedupe_key", key).maybeSingle());
          // A run that dies mid-way (a deploy, a restart) is left "running" and is
          // claimed again when its lease ends. After 12 such claims nothing claims
          // it, and it is neither succeeded nor failed, so the calendar stops
          // updating for good. Start it again.
          const stranded = previous && previous.attempts >= 12 && (previous.state === "pending" ||
            (previous.state === "running" && (!previous.lease_until || Date.parse(previous.lease_until) <= Date.now())));
          if (!previous) {
            const { error } = await db.from("integration_tasks").insert({ business_id: c.business_id, kind: "dispatch_seed", dedupe_key: key,
              payload: { generation: c.generation, recurring: true }, next_attempt_at:
                new Date(Math.max(Date.now(), (Date.parse(c.last_sync_at) || 0) + reconciliationIntervalMs)).toISOString() });
            if (error && error.code !== "23505") throw error;
          }
          else if (stranded || previous.state === "succeeded" || (previous.state === "failed" && previous.attempts >= 12 &&
              (!previous.next_attempt_at || Date.parse(previous.next_attempt_at) <= Date.now()))) {
            await unwrap(db.from("integration_tasks").update({ state: "pending", attempts: 0, lease_until: null,
              lease_token: null, next_attempt_at: new Date().toISOString() }).eq("id", previous.id)
              .eq("state", previous.state).eq("attempts", previous.attempts));
          }
        }
        if (connections.length < 1000) break;
      }
    } catch (error) {
      if (!["42P01", "PGRST202", "PGRST205"].includes(error.code)) console.error("[ServiceM8 reconciliation]", error.code || error.name);
    } finally { scheduling = false; }
  }
  // Settings live in the existing pricing JSON; no new columns or task kinds.
  // No defaults opt a business into customer sends.
  const followupView = config => ({ enabled: config?.enabled === true,
    steps: Array.isArray(config?.steps) ? config.steps : [] });
  function validateFollowups(input) {
    if (!input || typeof input.enabled !== "boolean" || !Array.isArray(input.steps) || input.steps.length > 6 ||
        (input.enabled && !input.steps.length)) throw fail("Choose up to six follow-up steps and explicitly enable or disable automatic sending.");
    let previous = 0;
    const ids = new Set();
    const steps = input.steps.map(step => {
      if (!step || typeof step.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(step.id) || ids.has(step.id) ||
          !Number.isInteger(step.delayDays) || step.delayDays <= previous || step.delayDays > 365 ||
          typeof step.subject !== "string" || !step.subject.trim() || step.subject.length > 200 || /[\r\n]/.test(step.subject) ||
          typeof step.body !== "string" || !step.body.trim() || step.body.length > 10000)
        throw fail("Each step needs a unique ID, increasing days from 1 to 365, a subject (up to 200 characters), and a message (up to 10000 characters).");
      const tokens = (step.subject + " " + step.body).match(/\{\{?\s*[a-z_]+\s*\}\}?/gi) || [];
      if (tokens.some(token => !["customer_name", "business_name", "quote_link"].includes(token.replace(/[{}\s]/g, ""))))
        throw fail("Supported message fields: {customer_name}, {business_name}, {quote_link}.");
      previous = step.delayDays; ids.add(step.id);
      return { id: step.id, delayDays: step.delayDays, subject: step.subject.trim(), body: step.body.trim() };
    });
    return { enabled: input.enabled, steps };
  }
  app.get("/api/sales/followup-settings", requireBusiness, wrap(async (req, res) => {
    const business = await unwrap(db.from("businesses").select("pricing_config").eq("id", req.businessId).maybeSingle());
    if (!business) throw fail("Business not found.", 404);
    res.json(followupView(business.pricing_config?.followups));
  }));
  app.put("/api/sales/followup-settings", requireBusiness, admin, wrap(async (req, res) => {
    const validated = validateFollowups(req.body);
    // Compare the whole JSON value so a concurrent rates/settings edit is never lost.
    for (let attempt = 0; attempt < 3; attempt++) {
      const business = await unwrap(db.from("businesses").select("pricing_config").eq("id", req.businessId).maybeSingle());
      if (!business) throw fail("Business not found.", 404);
      const old = business.pricing_config?.followups;
      const settings = { ...validated, senderUserId: req.userId,
        enabledAt: validated.enabled ? (old?.enabled === true && Number.isFinite(Date.parse(old.enabledAt)) ? old.enabledAt : new Date().toISOString()) : null };
      let write = db.from("businesses").update({ pricing_config: { ...(business.pricing_config || {}), followups: settings } }).eq("id", req.businessId);
      write = business.pricing_config == null ? write.is("pricing_config", null) : write.eq("pricing_config", JSON.stringify(business.pricing_config));
      if ((await unwrap(write.select("id"))).length) return res.json(followupView(settings));
    }
    throw fail("Business settings changed while saving. Reload and retry.", 409);
  }));
  // Automatic history is a privileged audit, never a general mailbox browser.
  app.get("/api/sales/followup-history", requireBusiness, admin, wrap(async (req, res) => {
    const integer = (key, fallback, max) => {
      const raw = req.query[key];
      if (raw === undefined) return fallback;
      if (typeof raw !== "string" || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) ||
          Number(raw) < (key.endsWith("Limit") || key === "limit" ? 1 : 0) || Number(raw) > max)
        throw fail("Invalid history pagination.");
      return Number(raw);
    };
    const limit = integer("limit", 50, 100), offset = integer("offset", 0, Number.MAX_SAFE_INTEGER - 101);
    const repliesLimit = integer("repliesLimit", 25, 100), repliesOffset = integer("repliesOffset", 0, Number.MAX_SAFE_INTEGER - 101);
    const tasks = await unwrap(db.from("integration_tasks")
      .select("id,dedupe_key,payload,state,created_at,completed_at").eq("business_id", req.businessId)
      .eq("kind", "reminder").eq("payload->>automaticCustomerFollowup", "true")
      .order("created_at", { ascending: false }).order("id").range(offset, offset + limit));
    const items = [];
    const business = await unwrap(db.from("businesses").select("pricing_config").eq("id", req.businessId).maybeSingle());
    for (const task of tasks.slice(0, limit)) {
      const jobId = task.payload?.jobId || null;
      const draftId = SM.stableUuid("automatic-followup", req.businessId, task.dedupe_key);
      const [draft, job] = await Promise.all([
        unwrap(db.from("conversation_drafts").select("id,user_id,payload,status,sent_message_id,created_at,updated_at")
          .eq("business_id", req.businessId).eq("id", draftId).maybeSingle()),
        jobId ? unwrap(db.from("jobs").select("id,customer_id,quote_id,status,details").eq("business_id", req.businessId).eq("id", jobId).maybeSingle()) : null,
      ]);
      const customer = job?.customer_id ? await unwrap(db.from("customers").select("id,name,email,followups_disabled")
        .eq("business_id", req.businessId).eq("id", job.customer_id).maybeSingle()) : null;
      const quote = job?.quote_id ? await unwrap(db.from("quotes").select("status")
        .eq("business_id", req.businessId).eq("id", job.quote_id).maybeSingle()) : null;
      const senderId = draft?.user_id || business?.pricing_config?.followups?.senderUserId;
      const account = senderId ? await unwrap(db.from("email_accounts").select("id")
        .eq("business_id", req.businessId).eq("user_id", senderId).eq("provider", "gmail").maybeSingle()) : null;
      const sent = account && draft?.sent_message_id ? await unwrap(db.from("emails")
        .select("subject,body_text,sent_at,thread_id").eq("business_id", req.businessId).eq("account_id", account.id)
        .eq("direction", "sent").eq("provider_message_id", draft.sent_message_id).maybeSingle()) : null;
      // Use the immutable task anchor, including for drafts created before the
      // opportunityId overwrite fix. Current quote dates can have moved on.
      const anchor = Number(String(task.dedupe_key).split(":")[2]);
      const address = value => String(value || "").match(/<([^>]+)>/)?.[1]?.trim().toLowerCase() || String(value || "").trim().toLowerCase();
      const recipient = address(draft?.payload?.to || customer?.email);
      const replies = [];
      let matched = 0, anyReply = false;
      if (account && Number.isFinite(anchor) && anchor > 0) {
        for (let start = 0; ; start += 1000) {
          const page = await unwrap(db.from("emails").select("id,subject,body_text,sent_at,thread_id,customer_id,from_address")
            .eq("business_id", req.businessId).eq("account_id", account.id).eq("direction", "received")
            .gt("sent_at", new Date(anchor).toISOString()).order("sent_at").order("id").range(start, start + 999));
          for (const mail of page) {
            const fromCustomer = !!((customer && mail.customer_id === customer.id) || (recipient && address(mail.from_address) === recipient));
            if (fromCustomer) anyReply = true;
            const associated = sent?.thread_id ? mail.thread_id === sent.thread_id :
              fromCustomer && (!sent?.sent_at || Date.parse(mail.sent_at) > Date.parse(sent.sent_at));
            if (!associated) continue;
            anyReply = true;
            if (matched++ >= repliesOffset) replies.push({ id: mail.id, subject: mail.subject || "", bodyText: mail.body_text || "", sent_at: mail.sent_at });
            if (replies.length > repliesLimit) break;
          }
          if (replies.length > repliesLimit || page.length < 1000) break;
        }
      }
      const stoppedReason = anyReply ? "customer_replied" : !job ? "job_unavailable" :
        customer?.followups_disabled ? "customer_opted_out" : job.details?.clientResponded ? "customer_responded" :
        !["quoted", "followup"].includes(job.status) || job.details?.approvedAt ? "job_closed" :
        !quote || !["sent", "viewed"].includes(quote.status) ? "quote_closed" :
        business?.pricing_config?.followups?.enabled !== true ? "followups_disabled" : null;
      const repliesHasMore = replies.length > repliesLimit;
      items.push({ id: task.id, jobId, customer_name: customer?.name || "", subject: sent?.subject ?? draft?.payload?.subject ?? "",
        bodyText: sent?.body_text ?? draft?.payload?.bodyText ?? "", sent_at: sent?.sent_at || null,
        status: draft?.status || task.state, created_at: task.created_at || draft?.created_at || null,
        stepId: task.payload?.stepId || null, task_status: task.state, stoppedReason,
        replyMatch: sent?.thread_id ? "thread" : sent?.sent_at ? "customer_after_send" : "customer_after_quote",
        replies: replies.slice(0, repliesLimit), repliesHasMore, repliesNextOffset: repliesHasMore ? repliesOffset + repliesLimit : null });
    }
    const hasMore = tasks.length > limit;
    res.json({ items, limit, offset, hasMore, nextOffset: hasMore ? offset + limit : null });
  }));
  const followupAnchor = job => {
    const raw = job?.details?.quoteSentAt;
    const at = typeof raw === "number" ? raw : typeof raw === "string" ? Date.parse(raw) : NaN;
    return Number.isFinite(at) && at > 0 ? at : null;
  };
  const followupKey = (job, step) => "customer-followup:" + job.id + ":" + followupAnchor(job) + ":" + step.id;
  function activeFollowups(business) {
    const raw = business?.pricing_config?.followups;
    if (raw?.enabled !== true || !SM.uuid(raw.senderUserId) || !Number.isFinite(Date.parse(raw.enabledAt))) return null;
    try { return { ...validateFollowups(raw), senderUserId: raw.senderUserId, enabledAt: raw.enabledAt }; } catch { return null; }
  }
  // The parent installs the existing OAuth helper; missing wiring fails closed.
  const followupToken = getValidAccessToken || (async () => null);
  const syncFollowupMailbox = createMailboxSync({ db, gmail: emailProvider, getValidAccessToken: followupToken });
  async function followupContext(businessId, jobId, stepId) {
    const [business, job] = await Promise.all([
      unwrap(db.from("businesses").select("id,name,pricing_config").eq("id", businessId).maybeSingle()),
      unwrap(db.from("jobs").select("id,business_id,customer_id,quote_id,status,details").eq("business_id", businessId).eq("id", jobId).maybeSingle()),
    ]);
    const config = activeFollowups(business), anchor = followupAnchor(job);
    if (!config || !job || !["quoted", "followup"].includes(job.status) || !anchor || anchor < Date.parse(config.enabledAt) || anchor > Date.now() ||
        job.details?.clientResponded || job.details?.approvedAt || !job.customer_id || !job.quote_id) return null;
    const [customer, quote, sender] = await Promise.all([
      unwrap(db.from("customers").select("*").eq("business_id", businessId).eq("id", job.customer_id).maybeSingle()),
      unwrap(db.from("quotes").select("id,status,public_token").eq("business_id", businessId).eq("id", job.quote_id).maybeSingle()),
      unwrap(db.from("users").select("role").eq("business_id", businessId).eq("id", config.senderUserId).maybeSingle()),
    ]);
    if (!customer || customer.followups_disabled === true || !/^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(customer.email || "") ||
        !quote || !["sent", "viewed"].includes(quote.status) || !sender || !["owner", "manager"].includes(sender.role)) return null;
    // When enabling an old quote, send only the latest due step, avoiding a
    // burst of every historical message. Identity stays stable across edits.
    const step = config.steps.filter(s => anchor + s.delayDays * 86400000 <= Date.now()).at(-1);
    if (!step || (stepId && step.id !== stepId)) return null;
    for (let offset = 0; ; offset += 1000) {
      const replies = await unwrap(db.from("emails").select("customer_id,from_address").eq("business_id", businessId)
        .eq("direction", "received").gt("sent_at", new Date(anchor).toISOString()).order("id").range(offset, offset + 999));
      if (replies.some(mail => mail.customer_id === customer.id ||
          String(mail.from_address || "").match(/<([^>]+)>/)?.[1]?.trim().toLowerCase() === customer.email.toLowerCase() ||
          String(mail.from_address || "").trim().toLowerCase() === customer.email.toLowerCase())) return null;
      if (replies.length < 1000) break;
    }
    const vars = { customer_name: customer.name?.split(" ")[0] || "there", business_name: business.name || "Your Business",
      quote_link: quote.public_token ? frontend + "/quote.html?t=" + encodeURIComponent(quote.public_token) : "" };
    if (!vars.quote_link && /\{\{?\s*quote_link\s*\}\}?/.test(step.subject + step.body)) return null;
    const fill = value => value.replace(/\{\{?\s*([a-z_]+)\s*\}\}?/g, (_, key) => vars[key]);
    const message = { to: customer.email, subject: fill(step.subject), bodyText: fill(step.body) };
    if (/[\r\n]/.test(message.subject) || message.subject.length > 998) return null;
    return { config, business, job, customer, step, message };
  }
  async function sendAutomaticFollowup(task) {
    let context = await followupContext(task.business_id, task.payload.jobId, task.payload.stepId);
    if (!context || task.dedupe_key !== followupKey(context.job, context.step)) return;
    // Refresh the mailbox before the last eligibility read; failed sync fails
    // closed, including replies not yet linked to this customer in the CRM.
    await syncFollowupMailbox(task.business_id, context.config.senderUserId);
    const auth = await followupToken(task.business_id, context.config.senderUserId, "gmail");
    if (!auth || auth.account.business_id !== task.business_id || auth.account.user_id !== context.config.senderUserId)
      throw fail("Connect the follow-up sender's Gmail account.", 409);
    context = await followupContext(task.business_id, task.payload.jobId, task.payload.stepId);
    if (!context || task.dedupe_key !== followupKey(context.job, context.step) || auth.account.user_id !== context.config.senderUserId) return;
    const draftId = SM.stableUuid("automatic-followup", task.business_id, task.dedupe_key);
    const scopeDraft = query => query.eq("id", draftId).eq("business_id", task.business_id).eq("user_id", context.config.senderUserId);
    await unwrap(db.from("conversation_drafts").upsert({ id: draftId, business_id: task.business_id,
      user_id: context.config.senderUserId, payload: { ...context.message, opportunityId: context.job.id }, status: "draft" },
      { onConflict: "id", ignoreDuplicates: true }));
    // Reuse Conversations' permanent send guard, beyond the queue's expiring
    // lease. A crashed/ambiguous send remains 'sending'/'unknown', never resent.
    const claimed = await unwrap(scopeDraft(db.from("conversation_drafts").update({ status: "sending", payload: { ...context.message, opportunityId: context.job.id },
      updated_at: new Date().toISOString() })).eq("status", "draft").select("id"));
    if (!claimed.length) return;
    const currentTask = await unwrap(db.from("integration_tasks").select("id").eq("id", task.id)
      .eq("business_id", task.business_id).eq("state", "running").eq("lease_token", task.lease_token).maybeSingle());
    if (!currentTask) return;
    const finalContext = await followupContext(task.business_id, task.payload.jobId, task.payload.stepId);
    if (!finalContext || task.dedupe_key !== followupKey(finalContext.job, finalContext.step) ||
        canonical(finalContext.message) !== canonical(context.message) ||
        canonical(finalContext.config) !== canonical(context.config)) return;
    const escape = value => String(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const bodyHtml = '<div style="white-space:pre-wrap">' + escape(context.message.bodyText) + '</div>';
    let sent;
    try {
      sent = await emailProvider.sendMessage(auth.accessToken, { from: auth.account.email_address, ...context.message, bodyHtml });
      if (!sent?.id) throw Error("Missing delivery confirmation");
    } catch (error) {
      await unwrap(scopeDraft(db.from("conversation_drafts").update({ status: error.code === "SEND_REJECTED" ? "draft" : "unknown" })));
      throw fail(error.code === "SEND_REJECTED" ? "Gmail rejected the automatic follow-up; it will retry." : "Follow-up delivery is unknown. Check Gmail Sent before sending manually.", 503);
    }
    // Post-delivery indexing failures cannot clear the permanent sending guard.
    await unwrap(scopeDraft(db.from("conversation_drafts").update({ status: "sent", sent_message_id: sent.id })));
    await unwrap(db.from("emails").upsert({ business_id: task.business_id, customer_id: context.customer.id,
      account_id: auth.account.id, provider_message_id: sent.id, thread_id: sent.threadId || null, direction: "sent",
      from_address: auth.account.email_address, to_addresses: context.message.to, subject: context.message.subject,
      body_text: context.message.bodyText, body_html: bodyHtml, snippet: context.message.bodyText.slice(0, 140), sent_at: new Date().toISOString() },
      { onConflict: "account_id,provider_message_id" }));
  }
  async function scheduleAutomaticFollowups() {
    for (let offset = 0; ; offset += 1000) {
      const businesses = await unwrap(db.from("businesses").select("id,name,pricing_config").order("id").range(offset, offset + 999));
      for (const business of businesses) {
        const config = activeFollowups(business);
        if (!config) continue;
        const jobs = await allRows(db, "jobs", business.id, "id,status,details");
        for (const job of jobs) {
          const anchor = followupAnchor(job);
          // Radar sends follow-ups for quotes that went out through ServiceM8; never double up.
          if (job.details?.followupsBy === "radar") continue;
          if (!["quoted", "followup"].includes(job.status) || !anchor || anchor < Date.parse(config.enabledAt) ||
              !config.steps.some(step => anchor + step.delayDays * 86400000 <= Date.now())) continue;
          const context = await followupContext(business.id, job.id);
          if (context) await enqueue(business.id, "reminder", followupKey(context.job, context.step),
            { automaticCustomerFollowup: true, jobId: job.id, stepId: context.step.id });
        }
      }
      if (businesses.length < 1000) break;
    }
  }
  async function customerFollowupsAllowed(businessId,job){if(!job?.customer_id)return true;const customer=await unwrap(db.from('customers').select('id,followups_disabled').eq('business_id',businessId).eq('id',job.customer_id).maybeSingle());return !!customer&&customer.followups_disabled!==true;}
  const runningLanes = new Set();
  async function tick(handoffsOnly = false) {
    const lane = handoffsOnly ? "quotes" : "background";
    if (runningLanes.has(lane)) return;
    runningLanes.add(lane);
    try {
      for (let i = 0; i < 5; i++) {
        const tasks = handoffsOnly ? await claimHandoffTask(db) : await unwrap(db.rpc("claim_integration_task"));
        const task = tasks?.[0];
        if (!task) break;
        try {
          if (task.kind === "dispatch_seed") await seedDispatch(task);
          else if (task.kind === "handoff") await transfer(task);
          else if (task.kind === "refresh_job")
            await refreshRemote(task.business_id, task.payload.uuid);
          else if (task.kind === "reminder" && task.payload.automaticCustomerFollowup === true) await sendAutomaticFollowup(task);
          else if (task.kind === "reminder") {
            const job=await unwrap(db.from('jobs').select('id,customer_id,status,details').eq('business_id',task.business_id).eq('id',task.payload.jobId).maybeSingle());
            const due=job?.details?.nextFollowUpAt;
            const current=job&&!['won','scheduled','completed','paid','cancelled','lost'].includes(job.status)&&due&&Date.parse(due)<=Date.now()&&task.dedupe_key===job.id+':'+due;
            if (sendNotification&&current&&await customerFollowupsAllowed(task.business_id,job))
              await sendNotification(db, {
                business_id: task.business_id,
                type: "sales_followup_due",
                title: "Sales follow-up due",
                message: task.payload.message,
                url: "/index.html?open=pipeline",
              });
          } else if (task.kind === "webhook") {
            let id = task.payload.uuid;
            if (task.payload.object === "jobmaterial") {
              try {
                const material = serviceM8Record((await call(task.business_id, "/jobmaterial/" + id + ".json")).data);
                id = material?.job_uuid;
              } catch (error) {
                if (error.status !== 404) throw error;
                // A deleted material has no parent in the payload. The durable
                // 15-minute full snapshot removes it from all pricing displays.
                id = null;
              }
            } else if (task.payload.object === "jobpayment") {
              const pay = (
                await call(task.business_id, "/jobpayment/" + id + ".json")
              ).data;
              id = pay.job_uuid;
            } else if (task.payload.object === "jobactivity") {
              let activity;
              try {
                activity = (await call(task.business_id, "/jobactivity/" + id + ".json")).data;
              } catch (error) {
                if (error.status !== 404) throw error;
                const c = await conn(task.business_id);
                if (!c) throw error;
                const previous = await unwrap(db.from("calendar_events").select("details")
                  .eq("business_id", task.business_id).eq("source", "servicem8")
                  .eq("external_id", id).maybeSingle());
                const linkedJobUuid = previous?.details?.jobUuid;
                // Completed dispatch history survives deleted remote activities.
                if (!SM.uuid(linkedJobUuid) && previous?.details?.status !== "Completed") await unwrap(db.rpc("sync_servicem8_dispatch_event", {
                  p_business_id: task.business_id, p_external_id: id, p_event: null,
                }));
                id = SM.uuid(linkedJobUuid) ? linkedJobUuid : null;
              }
              if (activity) {
                const c = await conn(task.business_id);
                if (!c) throw fail("ServiceM8 disconnected.");
                id = activity.job_uuid || null;
              }
            }
            if (id) await refreshRemote(task.business_id, id, { allowUnmappedDispatch: ["job", "jobactivity", "jobpayment", "jobmaterial"].includes(task.payload.object) });
          } else throw fail("Unknown integration task.");
          await unwrap(
            db
              .from("integration_tasks")
              .update({
                state: task.kind === "dispatch_seed" && task.payload.recurring ? "pending" : "succeeded",
                ...(task.kind === "dispatch_seed" && task.payload.recurring ? { attempts: 0,
                  next_attempt_at: new Date(Date.now() + reconciliationIntervalMs).toISOString() } : {}),
                completed_at: new Date().toISOString(),
                last_error: null,
                lease_until: null,
              })
              .eq("id", task.id)
              .eq("lease_token", task.lease_token)
              .eq("state", "running"),
          );
        } catch (e) {
          // The calendar sync is an internal task whose failure only staff see: keep the error's code and
          // first line with it, so a stalled sync says why (timeout, missing function, constraint) instead of only "failed".
          const hidden = !(e instanceof SM.ServiceM8Error) && e.code !== "AUTH_EXPIRED" && !e.publicMessage;
          const message = safeError(e) + (hidden && task.kind === "dispatch_seed"
            ? ` [${String(e.code || e.name || "error").slice(0, 40)}: ${String(e.message || "").split("\n")[0].slice(0, 160)}]` : "");
          // ServiceM8's own short reason for a rejected transfer (which field it refused), so a stuck quote can be fixed.
          const why = task.kind === "handoff" && e.providerReason ? ` [ServiceM8: ${String(e.providerReason).slice(0, 160)}]` : "";
          const failed = await unwrap(
            db
              .from("integration_tasks")
              .update({
                state: "failed",
                last_error: message + why,
                next_attempt_at: new Date(
                  Date.now() +
                    Math.min(3600000, 30000 * 2 ** Math.min(task.attempts, 8)),
                ).toISOString(),
                lease_until: null,
              })
              .eq("id", task.id)
              .eq("lease_token", task.lease_token)
              .eq("state", "running")
              .select("id"),
          );
          if (!failed.length) continue;
          if (task.kind !== "reminder") await unwrap(
            db
              .from("servicem8_connections")
              .update({ last_error: message })
              .eq("business_id", task.business_id),
          );
          if (task.kind !== "reminder" && task.attempts === 1 && sendNotification)
            await sendNotification(db, {
              business_id: task.business_id,
              type: "general",
              title: "ServiceM8 transfer needs attention",
              message,
              url: "/index.html?open=dashboard",
            });
        }
      }
    } catch (e) {
      if (e.code !== "PGRST202" && e.code !== "42P01")
        console.error("[ServiceM8 worker]", e.code || e.name);
    } finally {
      runningLanes.delete(lane);
    }
  }
  let reminderRunning = false;
  async function reminders() {
    if (reminderRunning) return;
    reminderRunning = true;
    try {
      await scheduleAutomaticFollowups();
      const jobs = await unwrap(
        db
          .from("jobs")
          .select("id,business_id,customer_id,status,details")
          .not("details->>nextFollowUpAt", "is", null)
          .lt("details->>nextFollowUpAt", new Date().toISOString())
          .order("id")
          .limit(1000),
      );
      for (const j of jobs) {
        if (
          ["won", "scheduled", "completed", "paid", "cancelled"].includes(
            j.status,
          )
        )
          continue;
        if(!await customerFollowupsAllowed(j.business_id,j))continue;
        await enqueue(
          j.business_id,
          "reminder",
          j.id + ":" + j.details.nextFollowUpAt,
          {
            message:
              (j.details.name || "A customer") + " has an overdue follow-up. Open the Follow-ups queue to review it.",
            jobId: j.id,
          },
        );
      }
    } catch (e) {
      if (e.code !== "42P01")
        console.error("[Sales reminders]", e.code || e.name);
    } finally {
      reminderRunning = false;
    }
  }
  // Bootstrap and maintain a durable recurring task, independently of browsers
  // and subscription delivery. Fixed keys dedupe across backend instances.
  const reconciliationStartup = setTimeout(scheduleReconciliation, 0);
  reconciliationStartup.unref();
  const reconciliationTimer = setInterval(scheduleReconciliation, 60000);
  reconciliationTimer.unref();
  const timer = setInterval(() => { void tick(true); void tick(); }, 15000);
  timer.unref();
  const reminderTimer = setInterval(reminders, 60000);
  reminderTimer.unref();
  // Shared with company-scoped callers; the caller supplies the authorized business ID.
  async function getMetrics(businessId, { start, end, bucket }) {
    start = Number(start);
    end = Number(end);
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start >= end ||
      end - start > 3660 * 86400000
    )
      throw fail("Choose a reporting range shorter than ten years.");
    const [jobs, customers, quotes, spend] = await Promise.all([
      allRows(db, "jobs", businessId),
      allRows(db, "customers", businessId),
      allRows(db, "quotes", businessId),
      allRows(db, "sales_spend", businessId),
    ]);
    const cs = new Map(customers.map((c) => [c.id, c])),
      qs = new Map(quotes.map((q) => [q.id, q]));
    const c = await conn(businessId);
    const maps = c ? await unwrap(db.from("external_object_mappings").select("local_id,external_uuid,snapshot")
      .eq("business_id", businessId).eq("connection_generation", c.generation).eq("object_type", "job")) : [];
    const priceCoverage = { source: "Current ServiceM8 snapshots for linked jobs; saved quote/job totals for other jobs",
      taxLabel: "Tax basis not specified", linked: 0, currentTotals: 0, unknownTotals: 0 };
    let records = jobs.filter(j=>!j.details?.testLeadArchivedAt).map((j) => {
      const c = cs.get(j.customer_id) || {},
        q = qs.get(j.quote_id);
      const links = maps.filter(m => m.local_id === j.id);
      const link = links.length === 1 ? links[0] : null;
      const latest = link && [j.details?.serviceM8Pricing, link.snapshot?.pricing, link.snapshot?.profile?.pricing]
        .filter(snapshot => snapshot?.jobUuid === link.external_uuid)
        .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))[0];
      const pricing = latest && serviceM8Number(latest.total) !== null ? latest : null;
      if (links.length) {
        priceCoverage.linked++;
        if (pricing) priceCoverage.currentTotals++; else priceCoverage.unknownTotals++;
      }
      return {
        ...j.details,
        jobId: j.id,
        databaseCreatedAt: j.created_at,
        quoteId: j.quote_id || j.details?.quoteId || null,
        serviceM8JobUuid: link?.external_uuid || j.details?.serviceM8JobUuid || null,
        stage: link?.snapshot?.status === "Unsuccessful" ? "lost" : j.status,
        name: c.name,
        source: c.source,
        total: links.length ? (pricing ? serviceM8Number(pricing.total) : null) : q?.amount ?? j.details?.total ?? 0,
        // Once a job is unlinked or its snapshot fails the uuid/generation/
        // tenant check above, only the verified `pricing` (or nothing) may be
        // read as the current ServiceM8 total downstream (by sales-metrics.js)
        // — the raw, unverified details.serviceM8Pricing from the initial
        // spread must never reach it, or a wrong-tenant/stale/mismatched or
        // no-longer-linked price could be reported as this job's booked
        // revenue.
        serviceM8Pricing: pricing || undefined,
        // A snapshot's tax basis is unknown; historical costs/GST cannot imply
        // a current margin. These are report-only overrides, never stored edits.
        ...(links.length ? { opportunityValue: pricing ? serviceM8Number(pricing.total) : 0,
          gstRegistered: undefined, estimatedMarginPct: undefined } : {}),
        // Imported rows are inserted today even when their original arrival
        // date is unknown. A saved quote date is usable; import time is not.
        createdAt: j.details?.createdAt || (j.details?.importedFrom === "servicem8" ? q?.created_at || null : j.created_at),
      };
    });
    records = LEAD_IDENTITY.selectRepresentatives(records,businessId);
    const settings = await unwrap(
      db
        .from("sales_settings")
        .select("probabilities")
        .eq("business_id", businessId)
        .maybeSingle(),
    );
    const report = METRICS.comparison(records, {
      range: { start, end },
      bucket: ["day", "week", "month"].includes(bucket)
        ? bucket
        : "day",
      spend,
      probabilities: settings?.probabilities || {},
    });
    report.pricing = priceCoverage;
    const importedRecords = records.filter(record => record.importedFrom === "servicem8");
    report.dateCoverage = {
      unknownLeadDates: importedRecords.filter(record => METRICS.leadTime(record) == null).length,
      unknownQuoteDates: importedRecords.filter(record => ["quoted", "followup"].includes(record.stage) && METRICS.quoteTime(record) == null).length,
      note: "Imported records without original arrival dates are excluded from lead cohorts. Imported quote stages without sent dates are excluded from date-based quote counts. Import time is not an original arrival, quote or win date.",
    };
    if (c) {
      const wins = records.filter(
        (r) =>
          METRICS.won(r) &&
          METRICS.winTime(r) >= start &&
          METRICS.winTime(r) < end,
      );
      const linked = wins
        .map((r) => maps.find((m) => m.local_id === r.jobId)?.snapshot)
        .filter(Boolean);
      report.invoicedRevenue =
        linked.length === wins.length &&
        linked.length > 0 &&
        linked.every((x) => x.invoicedTotal != null)
          ? linked.reduce((s, x) => s + x.invoicedTotal, 0)
          : null;
      report.collectedRevenue =
        linked.length === wins.length &&
        linked.length > 0 &&
        linked.every((x) => x.collectedTotal != null)
          ? linked.reduce((s, x) => s + x.collectedTotal, 0)
          : null;
      report.financialCoverage =
        linked.length +
        " of " +
        wins.length +
        " sales have linked ServiceM8 snapshots";
    }
    return report;
  }
  app.get(
    "/api/sales/metrics",
    requireBusiness,
    wrap(async (req, res) => {
      res.json(await getMetrics(req.businessId, req.query));
    }),
  );
  // Mounted before the legacy router: connection writes must use the tenant-safe adapter.
  app.use("/api/servicem8", (req, res) =>
    res
      .status(410)
      .json({ error: "Use the sales Connections integration endpoints." }),
  );
  return {
    getMetrics,
    tick,
    reminders,
    scheduleAutomaticFollowups,
    scheduleReconciliation,
    stop: () => {
      clearTimeout(reconciliationStartup);
      clearInterval(reconciliationTimer);
      clearInterval(timer);
      clearInterval(reminderTimer);
    },
    transfer,
    refreshRemote,
    // Business-scoped handoff service shared with Duet AI's automatic quoting.
    queueHandoff,
    handoffStatus,
    // Read-only paged ServiceM8 list for the AI historical import (GET only).
    readList: (businessId, path) => listRemote(businessId, path),
    // Authenticated ServiceM8 call for Duet AI's booking writer (jobactivity only; see ai/sm8Booking.js).
    request: (businessId, path, opts = {}) => call(businessId, path, opts),
    connection: (businessId) => conn(businessId),
  };
}
