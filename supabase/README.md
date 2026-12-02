# Supabase setup

The migration files are the source of truth for database changes. The production schema baseline in `migrations/20261126155816_remote_schema.sql` has already been recorded as applied. Do not edit that baseline; add later changes as new timestamped migrations.

Review a migration before applying it to the linked production project:

```sh
npx supabase db push --remote --dry-run
npx supabase db push --remote
```

The first command previews pending migrations. The second applies them. Do not commit `supabase/.temp`; it contains machine-specific CLI state.

Also configure Supabase **Authentication → URL Configuration** with the current development site's URL and approved redirect URLs. This app derives redirects from the page's current origin, so a VS Code Live Server URL is valid for development but must be allow-listed. Allow `studio.html`, `studio.html?teamInvite=*`, and `reset-password.html` on that development origin. Add the production origin separately when the production site is ready; the current dev server is not the production URL.

## Account email and recovery

The shared sign-in drawer supports resending signup confirmation and requesting a password reset. Reset links return to `reset-password.html`, where the user sets a new password. No service-role key or custom Edge Function is needed for either flow; Supabase Auth sends the emails.

For development, Supabase's default email service may be sufficient for occasional testing but has delivery and rate limits. Configure a custom SMTP provider under **Authentication → SMTP Settings** for reliable delivery to users. Store SMTP credentials only in the Supabase dashboard, never in the repository. Test both confirmation and password-reset emails from the actual VS Code Live Server origin. SMTP configuration is required for reliable email delivery, but does not itself implement Team invite or support notifications.

The `board-attachments` bucket is public so shared board previews can display attachments. Anyone with an attachment URL can access that file; do not upload sensitive documents.

Only the Supabase publishable key belongs in browser code. Never expose a service-role key or database password in the app.

## Contact support submissions

The `support_requests` table stores the name, email address, topic, message, and submission time for Contact Support requests. The public form can insert validated requests, but anonymous and authenticated users cannot read submissions. Review requests from the Supabase dashboard; email notifications are not configured. Configuring SMTP is necessary for notifications, but a notification handler still needs to be implemented.

## Owner admin console

The static `admin.html` page uses owner-authorized Edge Functions for site insights, account and billing views, support requests, and audited admin actions. Each admin function verifies the authenticated user's ID against the server-side `ADMIN_USER_ID` secret before using the service-role client. The browser never receives the service-role key.

Site analytics are monthly aggregates of page views and coarse LCP, INP, and CLS performance buckets by page. They do not store account IDs, board content, referrers, or raw metric values. The `pg_cron` job removes aggregate rows older than 13 months. The public metric endpoint validates the configured `APP_BASE_URL` origin and accepts only known routes and metric buckets.

The owner can grant Pro or Team access only to a currently Free account. These manual grants do not collect payment or create a Paystack subscription and remain until revoked. Paid subscription cancellation disables renewal while preserving access through the existing expiry date; it does not trigger a refund. Refunds are full-only and are separate actions. Paystack outcomes that cannot be confirmed are marked for manual review and must not be retried until reconciled. These actions require a reason and are recorded in `admin_action_audit`.

The admin analytics/actions migration is applied to production, and the admin functions are active. The server-side `ADMIN_USER_ID` secret must contain the owner's Supabase Auth user UUID; never put it in browser code. Redeploy these functions after changing their source:

```sh
npx supabase secrets set ADMIN_USER_ID=<owner-auth-user-uuid>
npx supabase functions deploy admin-console
npx supabase functions deploy admin-actions
npx supabase functions deploy record-site-metric --no-verify-jwt
npx supabase functions deploy start-checkout
npx supabase functions deploy cancel-subscription
npx supabase functions deploy paystack-webhook --no-verify-jwt
```

`record-site-metric` and `paystack-webhook` are public endpoints and are deployed without JWT verification. The metric endpoint validates `Origin` against `APP_BASE_URL`, rejects unknown routes and metric buckets, and stores no visitor identifier. The webhook independently verifies Paystack's signature. Do not use editable user metadata for admin authorization. Admin actions depend on the applied migration and configured Paystack secret. Test refund behavior only with Paystack test-mode transactions; never use a real payment for a test.

## Paystack billing

The billing migration and seven Edge Functions have been applied/deployed to the existing Supabase project `btokprmspwebfddztnho`. This is a backend deployment only; it does not publish the website. Checkout is not considered end-to-end verified until a Paystack test-mode payment and webhook have been exercised.

1. For future database changes, preview before applying:

   ```sh
   npx supabase db push --remote --dry-run
   ```

   Apply reviewed migrations with:

   ```sh
   npx supabase db push --remote
   ```

2. Edge Function secrets are configured in Supabase. Never expose or paste their values:

   - `PAYSTACK_SECRET_KEY`: use the Paystack test secret for testing. Switch to the live secret only when ready to launch paid billing.
   - `APP_BASE_URL`: the current site origin used for the Paystack return URL. Update this to the production site origin when it is ready.

3. Configure the webhook in the Paystack **test-mode** dashboard:

   ```text
   https://btokprmspwebfddztnho.supabase.co/functions/v1/paystack-webhook
   ```

   If a successful test checkout remains `pending` after configuring the webhook, Studio's **Refresh Subscription Details** action can reconcile the existing subscription from Paystack without starting another payment. The `reconcile-subscription` Edge Function must be deployed for this recovery action to work.

4. Open the current site, sign in with a test account, and run a test checkout. Confirm the first payment activates the plan and that the account page shows the renewal amount/date. Then test cancellation. Test renewal and failed-payment webhooks using Paystack's test tools before enabling live billing.

The public `pricing-estimates` function has been smoke-tested. The authenticated billing functions require a signed-in user and were confirmed to reject anonymous requests. No real payment has been made as part of deployment.

Pricing uses USD as its base. The pricing page may suggest a display currency using the visitor's IP through ipapi.co; the server obtains indicative FX rates from open.er-api.com. These displayed prices are estimates. Checkout recalculates the KES charge on the server, and the recurring KES amount is fixed for that subscription.

The pricing flow uses the Paystack Inline v2 modal via the transaction `access_code`. Boardie's sidecart shows the plan and KES renewal amount first; card/payment details remain in Paystack's hosted checkout. A secure Paystack authorization URL is offered as a new-tab fallback if Inline cannot open.

When a logged-out user chooses a paid plan, that checkout intent can resume after sign-in for up to 30 minutes. Older or malformed browser session markers are discarded so an unrelated later login does not reopen the checkout sidecart.

## Plan enforcement and Team workspaces

The tier-enforcement and paid-period-expiry migrations (`20261202095000` and `20261202103000`) were applied to the production project on 2026-12-02. An expired or inactive latest paid entitlement becomes Free; older paid entitlements do not restore access. Failed renewal events preserve the last paid-through expiry, while verified successful renewals extend access. The updated billing/admin functions and Team Edge Functions were deployed on 2026-12-02. The local browser changes still need to be published before the production site matches this source.

All tiers include canvas zoom. Free accounts can create up to three total active boards, including nested boards. Pro enables unlimited boards, attachments, alignment guides, and Bin recovery. Team adds shared workspaces and multiple department columns. Downgrades preserve existing boards and their data; server checks block new boards over the Free limit and new paid-only actions.

Studio uses Supabase Realtime to refresh board data in an open session and refreshes entitlement, workspace, and billing details when the page regains focus. Unsynced local edits are not replaced by incoming changes; updates to a board with a newer cloud version are rejected and surfaced so a stale tab cannot silently overwrite the newer copy. This behavior requires the pending `20261202110200_count_reachable_boards_for_free_limit.sql` migration, which also aligns the server's Free-plan count with boards reachable from active project references. It has not been applied to production. Review and explicitly approve it before running `npx supabase db push --remote`; no Auth email-provider configuration is needed for Realtime.

A Team workspace has five seats total, including the owner. Owners can invite editors or viewers using expiring links; links are valid for seven days and must be accepted by an account with the invited email address. Invite email delivery is not implemented. SMTP configuration is required before adding delivery, but the invite-email workflow and templates must also be implemented. Saved workspace billing fields are for account records only: this implementation does not generate invoices, issue refunds, or change the owner's subscription.

The functions below were deployed after the migrations on 2026-12-02. Re-run these commands after reviewing future source changes. Check migration state before any future schema push:

```sh
npx supabase migration list --remote
npx supabase db push --remote --dry-run
npx supabase functions deploy billing-status
npx supabase functions deploy start-checkout
npx supabase functions deploy paystack-webhook --no-verify-jwt
npx supabase functions deploy team-actions
npx supabase functions deploy accept-team-invite
npx supabase functions deploy admin-console
```

The updated `paystack-webhook` requires `migrations/20261202103000_enforce_paid_period_expiry.sql`, which is already applied in production. Publish the static site separately after the backend changes are live. Do not treat the Team controls as production-ready until the functions and site are deployed and role, seat-limit, invite-expiry, renewal, and downgrade behavior have been tested end-to-end.
