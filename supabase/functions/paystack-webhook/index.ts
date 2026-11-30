import { errorResponse, handleOptions, jsonResponse } from '../_shared/http.js';
import { paystackRequest, verifyAndCompletePayment } from '../_shared/paystack.js';
import { createAdminClient } from '../_shared/supabase.js';

function toHex(bytes) {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index++) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

async function validSignature(rawBody, signature) {
  const secret = Deno.env.get('PAYSTACK_SECRET_KEY');
  if (!secret || !signature) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-512' },
    false,
    ['sign']
  );
  const digest = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody));
  return constantTimeEqual(toHex(digest), signature.toLowerCase());
}

function getSubscriptionCode(data) {
  return data?.subscription?.subscription_code
    || data?.subscription_code
    || null;
}

function getNextPaymentAt(data) {
  const value = data?.subscription?.next_payment_date || data?.next_payment_date;
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
}

Deno.serve(async (request) => {
  if (request.method !== 'POST') return errorResponse('Method not allowed.', 405);
  const rawBody = await request.text();
  const signature = request.headers.get('x-paystack-signature');

  try {
    if (!(await validSignature(rawBody, signature))) return errorResponse('Invalid webhook signature.', 401);
    const payload = JSON.parse(rawBody);
    const eventType = payload?.event;
    const data = payload?.data || {};
    const eventIdentity = data.id || data.reference || data.subscription_code || data.subscription?.subscription_code;
    if (typeof eventType !== 'string' || eventIdentity === undefined || eventIdentity === null) {
      return errorResponse('Invalid Paystack webhook payload.', 400);
    }

    const eventKey = `${eventType}:${eventIdentity}`;
    const admin = createAdminClient();
    const { data: existingEvent, error: lookupError } = await admin
      .from('paystack_webhook_events')
      .select('event_key')
      .eq('event_key', eventKey)
      .maybeSingle();
    if (lookupError) throw new Error(`Could not check webhook idempotency: ${lookupError.message}`);
    if (existingEvent) return jsonResponse({ received: true, duplicate: true });

    if (eventType === 'charge.success') {
      if (typeof data.reference !== 'string') throw new Error('Charge event is missing its reference.');
      await verifyAndCompletePayment(admin, data.reference);
    } else if (eventType === 'subscription.create') {
      const planCode = data.plan?.plan_code || data.plan_code;
      const subscriptionCode = data.subscription_code;
      if (typeof planCode !== 'string' || typeof subscriptionCode !== 'string') {
        throw new Error('Subscription event is missing its plan or subscription code.');
      }
      const { error } = await admin.rpc('register_paystack_subscription', {
        p_plan_code: planCode,
        p_subscription_code: subscriptionCode,
        p_customer_code: data.customer?.customer_code || null,
        p_email_token: data.email_token || null,
        p_status: data.status || 'active',
        p_next_payment_at: getNextPaymentAt(data)
      });
      if (error) throw new Error(`Could not register the Paystack subscription: ${error.message}`);
    } else if (eventType === 'invoice.payment_success' || eventType === 'invoice.payment_failed' || eventType === 'subscription.disable') {
      const subscriptionCode = getSubscriptionCode(data);
      if (typeof subscriptionCode !== 'string') {
        throw new Error(`${eventType} event is missing its subscription code.`);
      }
      const status = eventType === 'invoice.payment_success'
        ? 'active'
        : eventType === 'invoice.payment_failed'
          ? 'past_due'
          : 'non-renewing';
      const { error } = await admin.rpc('update_paystack_subscription', {
        p_subscription_code: subscriptionCode,
        p_status: status,
        p_next_payment_at: getNextPaymentAt(data),
        p_cancelled_at: eventType === 'subscription.disable' ? new Date().toISOString() : null
      });
      if (error) throw new Error(`Could not update the Paystack subscription: ${error.message}`);
    }

    const { error: insertError } = await admin
      .from('paystack_webhook_events')
      .insert({
        event_key: eventKey,
        event_type: eventType,
        reference: typeof data.reference === 'string' ? data.reference : null
      });
    if (insertError && insertError.code !== '23505') {
      throw new Error(`Could not record the Paystack webhook event: ${insertError.message}`);
    }

    return jsonResponse({ received: true });
  } catch (error) {
    console.error('Paystack webhook processing failed:', error);
    return errorResponse('Webhook processing failed; Paystack should retry.', 500);
  }
});
