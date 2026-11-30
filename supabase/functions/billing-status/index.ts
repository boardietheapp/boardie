import { errorResponse, handleOptions, jsonResponse } from '../_shared/http.js';
import { createAdminClient, getAuthenticatedUser } from '../_shared/supabase.js';

Deno.serve(async (request) => {
  const options = handleOptions(request);
  if (options) return options;
  if (request.method !== 'GET' && request.method !== 'POST') {
    return errorResponse('Method not allowed.', 405);
  }

  const { user, error: authError } = await getAuthenticatedUser(request);
  if (!user) return errorResponse(authError, 401);

  try {
    const admin = createAdminClient();
    const now = new Date().toISOString();
    const { data: entitlements, error: entitlementError } = await admin
      .from('entitlements')
      .select('tier_key, expires_at')
      .eq('user_id', user.id)
      .eq('status', 'active')
      .or(`expires_at.is.null,expires_at.gt.${now}`)
      .order('granted_at', { ascending: false });
    if (entitlementError) throw new Error(`Could not load your plan: ${entitlementError.message}`);

    const entitlement = entitlements?.find((item) => ['pro', 'team'].includes(item.tier_key))
      || entitlements?.[0]
      || { tier_key: 'free', expires_at: null };

    const { data: subscriptions, error: subscriptionError } = await admin
      .from('billing_subscriptions')
      .select('product_id, status, currency, amount_minor_units, next_payment_at, expires_at, cancelled_at, created_at')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
      .limit(1);
    if (subscriptionError) throw new Error(`Could not load billing status: ${subscriptionError.message}`);

    const subscription = subscriptions?.[0] || null;
    let billingInterval = '';
    if (subscription) {
      const { data, error } = await admin.from('products')
        .select('billing_interval')
        .eq('id', subscription.product_id)
        .maybeSingle();
      if (error) throw new Error(`Could not load your billing cycle: ${error.message}`);
      billingInterval = data?.billing_interval || '';
    }

    const subscriptionIsCurrent = subscription
      && (!subscription.expires_at || Date.parse(subscription.expires_at) > Date.now());

    return jsonResponse({
      tier: entitlement.tier_key,
      expiresAt: entitlement.expires_at,
      subscription: subscription ? {
        status: subscription.status,
        currency: subscription.currency,
        amountMinorUnits: subscription.amount_minor_units,
        interval: billingInterval || null,
        nextPaymentAt: subscription.next_payment_at,
        expiresAt: subscription.expires_at,
        cancelledAt: subscription.cancelled_at,
        canCancel: subscriptionIsCurrent && ['active', 'past_due'].includes(subscription.status)
      } : null
    });
  } catch (error) {
    console.error('Could not load billing status:', error);
    return errorResponse(error.message || 'Could not load billing status.', 500);
  }
});
