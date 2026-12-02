import { errorResponse, handleOptions, jsonResponse } from '../_shared/http.js';
import { paystackRequest } from '../_shared/paystack.js';
import { createAdminClient, getAuthenticatedUser } from '../_shared/supabase.js';

Deno.serve(async (request) => {
  const options = handleOptions(request);
  if (options) return options;
  if (request.method !== 'POST') return errorResponse('Method not allowed.', 405);

  const { user, error: authError } = await getAuthenticatedUser(request);
  if (!user) return errorResponse(authError, 401);

  try {
    const admin = createAdminClient();
    const { data: subscription, error: lookupError } = await admin
      .from('billing_subscriptions')
      .select('paystack_subscription_code, paystack_email_token, status')
      .eq('user_id', user.id)
      .in('status', ['active', 'past_due'])
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (lookupError) throw new Error(`Could not load your subscription: ${lookupError.message}`);
    if (!subscription?.paystack_subscription_code || !subscription.paystack_email_token) {
      return errorResponse('There is no cancellable recurring subscription on this account.', 404);
    }

    await paystackRequest('/subscription/disable', 'POST', {
      code: subscription.paystack_subscription_code,
      token: subscription.paystack_email_token
    });

    const { error: updateError } = await admin.rpc('update_paystack_subscription', {
      p_subscription_code: subscription.paystack_subscription_code,
      p_status: 'non-renewing',
      p_next_payment_at: null,
      p_cancelled_at: new Date().toISOString()
    });
    if (updateError) throw new Error(`Paystack cancelled renewal, but Boardie could not update billing status: ${updateError.message}`);

    return jsonResponse({ status: 'non-renewing' });
  } catch (error) {
    console.error('Could not cancel Paystack subscription:', error);
    const message = error instanceof Error ? error.message : 'Could not cancel the subscription.';
    return errorResponse(message, 502);
  }
});
