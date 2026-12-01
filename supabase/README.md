# Supabase setup

The migration files are the source of truth for database changes. The production schema baseline in `migrations/20261126155816_remote_schema.sql` has already been recorded as applied. Do not edit that baseline; add later changes as new timestamped migrations.

Review a migration before applying it to the linked production project:

```sh
npx supabase db push --remote --dry-run
npx supabase db push --remote
```

The first command previews pending migrations. The second applies them. Do not commit `supabase/.temp`; it contains machine-specific CLI state.

Also configure Supabase **Authentication → URL Configuration** with the correct local development and production site URLs and redirect URLs. Signup redirects to `studio.html`.

The `board-attachments` bucket is public so shared board previews can display attachments. Anyone with an attachment URL can access that file; do not upload sensitive documents.

Only the Supabase publishable key belongs in browser code. Never expose a service-role key or database password in the app.

## Contact support submissions

The `support_requests` table stores the name, email address, topic, message, and submission time for Contact Support requests. The public form can insert validated requests, but anonymous and authenticated users cannot read submissions. Review requests from the Supabase dashboard; email notifications are not configured.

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
