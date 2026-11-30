# Claude Desktop and web connection

The connector is implemented locally. It has not been deployed, granted a production key or attached to a Claude account yet.

## Data and tools

The remote MCP endpoint is the existing Render backend plus `/api/claude/mcp`. Add it once as a web connector to the intended Claude account; that account can use it in Claude Desktop too. Claude queries current stored company records on each tool call. This is not an automatic stream of messages into Claude chats, nor a fresh ServiceM8 import per query.

- `turnkey_list_resources`: discover available tables and supported filters.
- `turnkey_list_records` / `turnkey_get_record`: company customers, leads, jobs, quotes, invoices, calendar events, staff accounts, work logs, equipment/service records, goals, source spend, ad reporting snapshots, sales events, quote history, job checklists, emails, notifications, attachments and staff/business availability. Customer contact information is included. Large collections are paginated.
- `turnkey_get_sales_metrics`: the same tenant-scoped computation as TurnKey Analytics, including verified current ServiceM8 pricing, cohort definitions and unknown-date/financial coverage. Date inputs are ISO dates/timestamps; default range is the past 30 days.
- `turnkey_get_staff`: the existing local/ServiceM8 staff directory and identity mappings for the current connection generation.
- `turnkey_company_profile`: company identity and saved pricing/workflow/policy settings, with credential fields excluded.
- `turnkey_get_attachment`: a five-minute download URL after checking both company ownership and the private storage path prefix.
- Optional `turnkey_update_customer` and `turnkey_update_followup`: edit contact fields, next follow-up date and sales notes. Read the current revision first. Each approved change requires `confirm: true` and a stable `request_id` UUID. Database comparison guards reject stale changes, and the audit ledger prevents a retry from repeating a successful write. Unknown outcomes require inspection before a new attempt.

This first connector does not expose deletion, account administration, arbitrary SQL, customer-message sending, quote approval/price rewriting, or external booking changes. Full company data access does not mean direct access to Supabase/Google/Meta/ServiceM8 credentials or another company.

## Activation after approval

1. Apply `supabase/migrations/20261130004043_claude_company_access.sql` to the existing project. It adds credentials/audit tables and one service-role-only issuance function. No existing customer/job data is rewritten.
2. Publish matching backend/frontend code to the production branch and verify deployment.
3. Sign in to TurnKey as the Nova Exterior company owner. Open Connections → Claude — company access. Choose whether to allow the two supported edit tools, then Grant Claude access. Changing permissions or regenerating rotates the company key and immediately revokes the previous one.
4. In the intended Claude account, open Customize → Connectors → Add → Custom → Web. Name it TurnKey, enter the MCP URL, choose the non-OAuth/fixed-header setup, and add `Authorization` with `Bearer ` followed by the one-time key. Keep the value private. New credential entry must be completed by the user directly in Claude's settings, not pasted into a chat.
5. Enable the connector in a new Claude conversation. Test with a read-only request for the next seven days' bookings, then a sales report. Verify access history in TurnKey. Verify an approved contact edit separately if writes are enabled.

No new third-party service credential or billing plan is required by this implementation. Existing hosting and the intended Claude account's connector availability still apply. No production deployment or end-to-end Claude connection is claimed until it has been verified.

## Authentication and revocation

Keys contain 256 random bits and are displayed once. Only SHA-256 hashes are stored. Keys have no scheduled expiry but can be revoked at any time in TurnKey. Each request rechecks the authorising owner's current company membership and role. Removing that ownership blocks use. Credential and audit tables have RLS enabled and no public/anon/authenticated table grants; only the trusted service backend can access them. The owner-facing endpoints never return token hashes or an existing key.

Requests are rate-limited, body sizes bounded, browser origins checked, and read projections fixed. Reads are logged before data is returned; write IDs/results are stored for safe replay. The tool set supports current metadata-based MCP requests and the 2025 initialise handshake, using stateless JSON responses. Old standalone SSE polling returns 405.

## Validation

Focused checks cover hashed issuance/rotation, role/company isolation, revocation, origin/protocol rejection, data projections, authoritative metric delegation, revision guards, replay-safe mutations, attachment scope and repeatable local database migration. Desktop/mobile UI checks use fake credentials and verify grant/revoke instructions, key secrecy, audit display and company/employee isolation. Real customer data is never sent to Claude by these tests.
