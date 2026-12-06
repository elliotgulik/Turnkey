# ServiceM8 quote delivery — 7 December 2026

## Current local release

- Save quote saves customer-entered service prices in TurnKey without an email or ServiceM8 handoff.
- Send quote through ServiceM8 saves customer, job contacts, address, itemised services, GST and the quote PDF, then opens the matching ServiceM8 job.
- The operator must use ServiceM8's native Send Quote action and send the email there. This is the documented quote workflow with quote acceptance and ServiceM8 quote follow-up automation.
- Transfer success alone is not evidence of customer delivery. It must not manufacture quoteSentAt or trigger TurnKey email follow-ups.
- No generic API email, fake quote-sent flag, customer test email, or follow-up activation was performed in this change.

## Verified blocker

Nova Exterior's live connection was read (auth_mode only) and is `api_key`.
ServiceM8 explicitly limits its Messaging API to OAuth public applications. The public app does not have to be listed in its marketplace.

Required setup before automatic email can be enabled:
1. Register a ServiceM8 Development Partner account and create the TurnKey app.
2. Configure its OAuth credentials privately on the backend and connect the same ServiceM8 business through OAuth. Preserve existing job mappings and verify connection generation handling before reconnecting.
3. Use ServiceM8's document-template endpoint for its native Quote template and supported acceptance workflow.
4. Confirm with ServiceM8 or a controlled test that sending through the chosen API generates the actual quote-sent event and schedules the configured Quote Follow Up automation. The public Messaging API docs do NOT promise this.
5. Add a durable send receipt/uncertain-delivery state so retries cannot email the customer twice. Enable only after the above has been verified.

Do not promise automation based solely on writing quote_sent=1 or uploading an attachment.

## Primary references
- https://developer.servicem8.com/docs/messaging-overview
- https://developer.servicem8.com/docs/authentication
- https://developer.servicem8.com/reference/send_email
- https://developer.servicem8.com/reference/produce_templated_document
- https://support.servicem8.com/help-center/desktop/basics/how-to-build-and-send-your-first-quote
- https://support.servicem8.com/help-center/servicem8-add-ons/automation/quote-follow-up-automation
