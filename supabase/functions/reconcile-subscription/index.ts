import { errorResponse, handleOptions, jsonResponse } from '../_shared/http.js';
import { paystackRequest } from '../_shared/paystack.js';
import { createAdminClient, getAuthenticatedUser } from '../_shared/supabase.js';

type PaystackSubscription = {
  plan?: { plan_code?: string };
  plan_code?: string;
};

function getPlanCode(subscription: PaystackSubscription) {
  return subscription?.plan?.plan_code || subscription?.plan_code || null;
}

Deno.serve(async (request) => {
  const options = handleOptions(request);
  if (options) return options;
  if (request.method !== 'POST') return errorResponse('Method not allowed.', 405);

  const { user, error: authError } = await getAuthenticatedUser(request);
  if (!user) return errorResponse(authError, 401);

  try {
    const admin = createAdminClient();
    const { data: subscriptions, error: lookupError } = await admin
      .from('billing_subscriptions')
      .select('source_order_id, paystack_plan_code, paystack_subscription_code, paystack_email_token, status')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
      .limit(1);
    if (lookupError) throw new Error(`Could not load your subscription: ${lookupError.message}`);

    const subscription = subscriptions?.[0];
    if (!subscription) return errorResponse('No subscription was found for this account.', 404);
    if (subscription.paystack_subscription_code && subscription.paystack_email_token) {
      return jsonResponse({ reconciled: true, status: subscription.status });
    }
    if (subscription.status !== 'pending' || !subscription.paystack_plan_code) {
      return errorResponse('This subscription cannot be reconciled automatically.', 409);
    }

    if (!subscription.source_order_id) {
      return errorResponse('The pending subscription is not linked to a payment order.', 409);
    }

    const { data: order, error: orderError } = await admin
      .from('orders')
      .select('paystack_reference, product_id, charge_amount_minor_units, currency, status')
      .eq('id', subscription.source_order_id)
      .eq('user_id', user.id)
      .maybeSingle();
    if (orderError) throw new Error(`Could not load the payment order: ${orderError.message}`);
    if (!order || order.status !== 'paid' || order.currency !== 'KES') {
      return errorResponse('The payment order could not be verified. No changes were made.', 409);
    }

    const transaction = await paystackRequest(
      `/transaction/verify/${encodeURIComponent(order.paystack_reference)}`
    );
    const metadata = transaction.metadata || {};
    const customerId = transaction.customer?.id;
    if (
      transaction.status !== 'success'
      || transaction.reference !== order.paystack_reference
      || transaction.currency !== order.currency
      || transaction.amount !== Number(order.charge_amount_minor_units)
      || metadata.order_id !== subscription.source_order_id
      || metadata.user_id !== user.id
      || metadata.product_id !== order.product_id
      || !Number.isSafeInteger(customerId)
    ) {
      return errorResponse('Paystack could not verify the original payment details. No changes were made.', 409);
    }

    const result = await paystackRequest(
      `/subscription?customer=${encodeURIComponent(String(customerId))}&perPage=100`
    );
    if (!Array.isArray(result)) throw new Error('Paystack returned an invalid subscription list.');

    const matches = result.filter((item) => getPlanCode(item) === subscription.paystack_plan_code);
    console.info('Paystack subscription reconciliation lookup:', {
      listedSubscriptions: result.length,
      matchingPlans: matches.length
    });
    if (matches.length === 0) {
      return errorResponse('Paystack returned no subscription for the verified customer and pending plan. No changes were made.', 404);
    }
    if (matches.length !== 1) {
      return errorResponse('More than one Paystack subscription matched this plan. No changes were made.', 409);
    }

    let paystackSubscription = matches[0];
    if (typeof paystackSubscription.email_token !== 'string' || !paystackSubscription.email_token) {
      if (typeof paystackSubscription.subscription_code !== 'string' || !paystackSubscription.subscription_code) {
        return errorResponse('Paystack did not return cancellation details. No changes were made.', 502);
      }
      paystackSubscription = await paystackRequest(
        `/subscription/${encodeURIComponent(paystackSubscription.subscription_code)}`
      );
    }

    const subscriptionCode = paystackSubscription?.subscription_code;
    const emailToken = paystackSubscription?.email_token;
    const status = paystackSubscription?.status;
    if (
      typeof subscriptionCode !== 'string' || !subscriptionCode
      || typeof emailToken !== 'string' || !emailToken
      || typeof status !== 'string' || !status
    ) {
      return errorResponse('Paystack did not return complete subscription details. No changes were made.', 502);
    }

    const { error: registerError } = await admin.rpc('register_paystack_subscription', {
      p_plan_code: subscription.paystack_plan_code,
      p_subscription_code: subscriptionCode,
      p_customer_code: paystackSubscription.customer?.customer_code || null,
      p_email_token: emailToken,
      p_status: status,
      p_next_payment_at: typeof paystackSubscription.next_payment_date === 'string'
        && Number.isFinite(Date.parse(paystackSubscription.next_payment_date))
        ? paystackSubscription.next_payment_date
        : null
    });
    if (registerError) throw new Error(`Could not register the Paystack subscription: ${registerError.message}`);

    return jsonResponse({ reconciled: true, status });
  } catch (error) {
    console.error('Could not reconcile Paystack subscription:', error);
    const message = error instanceof Error ? error.message : 'Could not reconcile the subscription.';
    return errorResponse(message, 502);
  }
});
