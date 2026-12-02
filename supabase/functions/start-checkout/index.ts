import { errorResponse, handleOptions, jsonResponse } from '../_shared/http.js';
import { getUsdRates, toMinorUnits } from '../_shared/fx.js';
import { paystackRequest } from '../_shared/paystack.js';
import { createAdminClient, getAuthenticatedUser } from '../_shared/supabase.js';

function getCallbackUrl() {
  const configured = Deno.env.get('APP_BASE_URL');
  if (!configured) throw new Error('APP_BASE_URL is not configured.');
  const base = new URL(configured);
  if (base.protocol !== 'https:' && base.hostname !== 'localhost' && base.hostname !== '127.0.0.1') {
    throw new Error('APP_BASE_URL must use HTTPS except for local development.');
  }
  return new URL('/pricing.html', base).toString();
}

Deno.serve(async (request) => {
  const options = handleOptions(request);
  if (options) return options;
  if (request.method !== 'POST') return errorResponse('Method not allowed.', 405);

  const { user, error: authError } = await getAuthenticatedUser(request);
  if (!user) return errorResponse(authError, 401);
  if (!user.email) return errorResponse('Your account needs an email address before checkout.', 400);

  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse('Invalid checkout request.', 400);
  }

  const productId = body?.productId;
  const displayCurrency = typeof body?.displayCurrency === 'string'
    ? body.displayCurrency.toUpperCase()
    : 'USD';
  if (!['pro_monthly', 'pro_annual', 'team_monthly', 'team_annual'].includes(productId)) {
    return errorResponse('Choose a valid paid plan.', 400);
  }
  if (!/^[A-Z]{3}$/.test(displayCurrency)) {
    return errorResponse('Choose a valid display currency.', 400);
  }

  try {
    const admin = createAdminClient();
    const { data: product, error: productError } = await admin
      .from('products')
      .select('id, name, description, billing_interval, is_active, amount_usd_cents, tier_key')
      .eq('id', productId)
      .eq('is_active', true)
      .maybeSingle();

    if (productError) throw new Error(`Could not load the selected plan: ${productError.message}`);
    if (!product || !['pro', 'team'].includes(product.tier_key) || product.amount_usd_cents <= 0) {
      return errorResponse('This plan is not currently available for purchase.', 404);
    }

    const { data: existingSubscriptions, error: subscriptionError } = await admin
      .from('billing_subscriptions')
      .select('status, expires_at')
      .eq('user_id', user.id)
      .in('status', ['active', 'pending', 'past_due', 'non-renewing'])
      .order('created_at', { ascending: false });
    if (subscriptionError) throw new Error(`Could not check your existing subscriptions: ${subscriptionError.message}`);
    const now = Date.now();
    const hasCurrentSubscription = existingSubscriptions?.some((subscription) =>
      subscription.status === 'pending'
      || !subscription.expires_at
      || Date.parse(subscription.expires_at) > now
    );
    if (hasCurrentSubscription) {
      return errorResponse('You already have a subscription in progress or active. Manage it in Studio before starting another plan.', 409);
    }

    const { data: latestPaidEntitlements, error: entitlementError } = await admin
      .from('entitlements')
      .select('id, tier_key, status, expires_at')
      .eq('user_id', user.id)
      .in('tier_key', ['pro', 'team'])
      .order('granted_at', { ascending: false, nullsFirst: false })
      .order('id', { ascending: false })
      .limit(1);
    if (entitlementError) throw new Error(`Could not check your existing plan access: ${entitlementError.message}`);
    const latestPaidEntitlement = latestPaidEntitlements?.[0];
    const hasCurrentPaidEntitlement = latestPaidEntitlement?.status === 'active'
      && (!latestPaidEntitlement.expires_at || Date.parse(latestPaidEntitlement.expires_at) > Date.now());
    if (hasCurrentPaidEntitlement) {
      return errorResponse('Your account already has paid plan access. Contact support before starting another subscription.', 409);
    }

    const { rates, updatedAt } = await getUsdRates();
    const usdToKes = Number(rates.KES);
    const usdToDisplay = Number(rates[displayCurrency]);
    if (!Number.isFinite(usdToKes) || usdToKes <= 0 || !Number.isFinite(usdToDisplay) || usdToDisplay <= 0) {
      throw new Error('The exchange-rate provider does not support the selected currency.');
    }

    const usdAmount = Number(product.amount_usd_cents) / 100;
    const chargeAmountMinor = toMinorUnits(usdAmount * usdToKes, 'KES');
    const displayAmountMinor = toMinorUnits(usdAmount * usdToDisplay, displayCurrency);
    if (!chargeAmountMinor || !displayAmountMinor) throw new Error('Could not calculate the checkout amount.');

    const reference = `boardie_${crypto.randomUUID().replaceAll('-', '')}`;
    const plan = await paystackRequest('/plan', 'POST', {
      name: `Boardie ${product.name} ${reference.slice(-8)}`,
      description: product.description || product.name,
      interval: product.billing_interval,
      amount: chargeAmountMinor,
      currency: 'KES'
    });
    if (!plan?.plan_code) throw new Error('Paystack did not return a recurring plan code.');

    const { data: order, error: orderError } = await admin
      .from('orders')
      .insert({
        user_id: user.id,
        product_id: product.id,
        paystack_reference: reference,
        amount_usd_cents: product.amount_usd_cents,
        currency: 'KES',
        charge_amount_minor_units: chargeAmountMinor,
        display_currency: displayCurrency,
        display_amount_minor_units: displayAmountMinor,
        fx_rate: usdToKes,
        paystack_plan_code: plan.plan_code,
        status: 'pending'
      })
      .select('id')
      .single();

    if (orderError) throw new Error(`Could not create the payment order: ${orderError.message}`);

    let checkout;
    try {
      checkout = await paystackRequest('/transaction/initialize', 'POST', {
        email: user.email,
        amount: chargeAmountMinor,
        currency: 'KES',
        reference,
        plan: plan.plan_code,
        callback_url: getCallbackUrl(),
        metadata: {
          order_id: order.id,
          user_id: user.id,
          product_id: product.id,
          base_amount_usd_cents: product.amount_usd_cents,
          fx_rate_usd_to_kes: usdToKes,
          display_currency: displayCurrency,
          display_amount_minor_units: displayAmountMinor
        }
      });
    } catch (error) {
      await admin.from('orders').update({ status: 'failed' }).eq('id', order.id);
      throw error;
    }

    if (typeof checkout?.authorization_url !== 'string' || typeof checkout?.access_code !== 'string') {
      throw new Error('Paystack did not return a complete checkout session.');
    }
    return jsonResponse({
      authorizationUrl: checkout.authorization_url,
      accessCode: checkout.access_code,
      reference,
      amountMinorUnits: chargeAmountMinor,
      currency: 'KES',
      displayCurrency,
      displayAmountMinorUnits: displayAmountMinor,
      fxRateUsdToKes: usdToKes,
      rateUpdatedAt: updatedAt
    });
  } catch (error) {
    console.error('Could not start Paystack checkout:', error);
    const message = error instanceof Error ? error.message : 'Could not start checkout. Please try again.';
    return errorResponse(message, 502);
  }
});
