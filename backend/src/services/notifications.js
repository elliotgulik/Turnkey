import { randomUUID } from 'node:crypto'
// Push notifications via OneSignal (Web Push) — not Firebase, per the
// stack decision. This module is a pure function, same shape as
// providers/gmail.js / providers/googleCalendar.js: it doesn't hold its
// own Supabase client, the caller (index.js, which already has authClient)
// passes one in — mirrors how every other backend module in this app talks
// to Supabase.
//
// isConfigured() gates every route that uses this, same pattern as
// isStripeConfigured()/isAiConfigured() in index.js — a business/deployment
// missing ONESIGNAL_APP_ID/ONESIGNAL_API_KEY still boots and works
// normally, push just quietly does nothing until those are set.

const ONESIGNAL_APP_ID = process.env.ONESIGNAL_APP_ID || ''
const ONESIGNAL_API_KEY = process.env.ONESIGNAL_API_KEY || '' // REST API key, never exposed to the frontend — only the App ID is public

export const isConfigured = () => !!(ONESIGNAL_APP_ID && ONESIGNAL_API_KEY)

// New enquiries, customer outcomes and replies. Reminders remain in task/history views.
export const ACTIONABLE_NOTIFICATION_TYPES = new Set(['new_lead','customer_reply','email_received','customer_question','quote_accepted','payment_received','invoice_paid','duet_approval','email_sent','booking_confirmed','radar_task']);
export const isActionableNotification = type => ACTIONABLE_NOTIFICATION_TYPES.has(type);


// Actually calls OneSignal's REST API. Targets specific subscription ids
// (not a broadcast/segment) so a push only ever reaches devices that
// belong to this business — resolved by the caller from
// notification_subscriptions before this is called.
function pushError(code,message,status){return Object.assign(new Error(message),{code,providerStatus:status});}
function notificationUrl(value){
  const origin=new URL(process.env.FRONTEND_URL||'https://turnkeycrm.net').origin;
  const target=new URL(value||'/index.html?open=leads',origin);
  if(target.protocol!=='https:'||target.origin!==origin)throw pushError('invalid_push_url','The notification link must point to the HTTPS TurnKey app.');
  return target.href;
}
async function pushToOneSignal(subscriptionIds, { title, message, url }) {
  if (!subscriptionIds.length) return { ok: true, skipped: 'no_subscriptions' }
  const res = await fetch('https://api.onesignal.com/notifications?c=push', {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json', Authorization: 'Key ' + ONESIGNAL_API_KEY.trim().replace(/^(?:Key|Basic)\s+/i,'') },
    body: JSON.stringify({app_id: ONESIGNAL_APP_ID.trim(),include_subscription_ids: subscriptionIds,
      headings: { en: title },contents: { en: message },url: notificationUrl(url)})
  });
  const body=await res.json().catch(()=>({}));
  const errors=JSON.stringify(body.errors||'');
  if(res.status===401||res.status===403)throw pushError('push_credentials_rejected','OneSignal rejected the backend App API key. Check ONESIGNAL_APP_ID and ONESIGNAL_API_KEY belong to the same OneSignal app in Render.',res.status);
  if(!res.ok){
    if(/subscri|player/i.test(errors))throw pushError('push_subscription_rejected','OneSignal could not find an active phone subscription for this app. Disable and enable phone alerts again.',res.status);
    if(/url|https/i.test(errors))throw pushError('push_url_rejected','OneSignal rejected the notification link. Check the backend FRONTEND_URL is https://turnkeycrm.net.',res.status);
    throw pushError('push_request_rejected','OneSignal rejected the request (HTTP '+res.status+'). Check the OneSignal app and push settings.',res.status);
  }
  if(typeof body.id!=='string'||!body.id||body.recipients===0)throw pushError('push_no_recipients','OneSignal accepted no active phone subscriptions. Disable and enable phone alerts again.',res.status);
  return {id:body.id,...(Number.isFinite(body.recipients)?{recipients:body.recipients}:{})};
}

// The one function every event hook (new lead, quote approved, job booked,
// payment received, invoice overdue...) calls. Never throws — a failed
// push should never take down the caller's own request (e.g. saving a
// lead must still succeed even if OneSignal is down); every failure is
// logged and swallowed here, matching notifyOwner()'s "notifications are a
// convenience layer, never a blocker" principle on the frontend.
//
//   sendNotification(supabase, {
//     business_id, type, title, message, url,
//     user_id,          // optional — target one specific user's devices instead of the whole business
//   })
export async function sendNotification(supabase, { business_id, type, title, message, url, user_id }) {
  if (!isActionableNotification(type)) return { ok: true, skipped: 'notification_type_disabled' }
  if (!business_id || !title || !message) {
    console.error('[Notify] missing required field(s)', { business_id, type, title, message })
    return { ok: false, error: 'missing_required_field' }
  }

  // "recipient" for logging purposes below — the whole business, or one
  // specific staff member if user_id is scoped (see job_assigned).
  const recipient = user_id ? `business ${business_id}, user ${user_id}` : `business ${business_id}`

  // Always log to the in-app notification centre (Phase 5), independent of
  // whether push actually goes out — a business that's never turned on
  // push (or hasn't granted browser permission) still gets full history.
  const notificationId=randomUUID();
  const { error: logErr } = await supabase.from('notifications').insert({
    id:notificationId,business_id, user_id: user_id || null, type: type || 'general', title, message, url: url || null
  })
  if (logErr) console.error('[Notify] failed to write in-app notification row', { type, recipient, error: logErr })

  if (!isConfigured()) {
    const missing = [!ONESIGNAL_APP_ID && 'ONESIGNAL_APP_ID', !ONESIGNAL_API_KEY && 'ONESIGNAL_API_KEY'].filter(Boolean).join(' and ')
    console.log('[Notify]', type || 'general', '→', recipient, `— skipped: OneSignal not configured on this server (missing ${missing} — in-app row still written)`)
    return { ok: true, skipped: 'onesignal_not_configured' }
  }

  try {
    // Settings → Notifications lets a business turn push off for one
    // specific event type (e.g. "Quote viewed" pushes but "Invoice
    // overdue" doesn't) — respected here, not just at the UI layer. No row
    // for this event yet defaults to on (matches the UI's own
    // `!pref||pref.push_enabled!==false` default-on read in index.html).
    if (type) {
      const { data: pref } = await supabase.from('notification_preferences')
        .select('push_enabled').eq('business_id', business_id).eq('event', type).maybeSingle()
      if (pref && pref.push_enabled === false) {
        console.log('[Notify]', type, '→', recipient, '— skipped: push disabled for this event in Settings')
        return { ok: true, skipped: 'push_disabled_for_event' }
      }
    }

    let q = supabase.from('notification_subscriptions').select('onesignal_subscription_id').eq('business_id', business_id).eq('enabled', true)
    if (user_id) q = q.eq('user_id', user_id)
    const { data: subs, error: subErr } = await q
    if (subErr) throw subErr
    const ids = (subs || []).map(s => s.onesignal_subscription_id)
    if (!ids.length) {
      console.log('[Notify]', type || 'general', '→', recipient, '— no enabled device subscriptions found, nothing to push to (in-app row still written)')
      return { ok: true, skipped: 'no_subscriptions' }
    }
    const result = await pushToOneSignal(ids, { title, message, url })
    // "OneSignal response" — logged in full so a push that OneSignal
    // accepted but silently dropped (e.g. 0 recipients on their end due to
    // an invalid/stale subscription id) is visible here instead of only
    // showing as a false "success".
    console.log('[Notify]', type || 'general', '→', recipient, `(${ids.length} device${ids.length === 1 ? '' : 's'}) — OneSignal response:`, JSON.stringify(result))
    return { ok: true, sentTo: ids.length, result }
  } catch (err) {
    console.error('[Notify] OneSignal push FAILED', { type, recipient, error: err.message })
    const code=err.code||'push_delivery_failed';
    const message=err.code&&String(err.code).startsWith('push_')||code==='invalid_push_url'?err.message:err.name==='TimeoutError'?'OneSignal timed out. Please retry.':'Push delivery failed. Please retry or check backend notification settings.';
    if(!logErr){try{await supabase.from('notifications').update({data:{push:{status:'failed',code,message,...(err.providerStatus?{providerStatus:err.providerStatus}:{}),at:new Date().toISOString()}}}).eq('id',notificationId).eq('business_id',business_id);}catch{/* A diagnostic write must not prevent a response. */}}
    return { ok: false, code, error:message }
  }
}
