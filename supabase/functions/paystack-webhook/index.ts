import { errorResponse, handleOptions, jsonResponse } from '../_shared/http.js';
import { paystackRequest, verifyAndCompletePayment } from '../_shared/paystack.js';
import { createAdminClient } from '../_shared/supabase.js';

type PaystackEventData = {
  id?: number | string;
  reference?: string;
  subscription_code?: string;
  subscription?: { subscription_code?: string; next_payment_date?: string };
  next_payment_date?: string;
  plan?: { plan_code?: string };
  plan_code?: string;
  customer?: { customer_code?: string };
  email_token?: string;
  status?: string;
  transaction?: { reference?: string; id?: number };
  transaction_reference?: string;
  transaction_id?: number;
  amount?: number | string;
};

function toHex(bytes: ArrayBuffer) {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(left: string, right: string) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index++) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

async function validSignature(rawBody: string, signature: string | null) {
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

function getSubscriptionCode(data: PaystackEventData) {
  return data?.subscription?.subscription_code
    || data?.subscription_code
    || null;
}

function getNextPaymentAt(data: PaystackEventData) {
  const value = data?.subscription?.next_payment_date || data?.next_payment_date;
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
}

Deno.serve(async (request) => {
  if (request.method !== 'POST') return errorResponse('Method not allowed.', 405);
  const rawBody = await request.text();
  const signature = request.headers.get('x-paystack-signature');

  try {
    if (!(await validSignature(rawBody, signature))) return errorResponse('Invalid webhook signature.', 401);
    const payload: { event?: unknown; data?: PaystackEventData } = JSON.parse(rawBody);
    const eventType = payload?.event;
    const data = payload?.data || {};
    const invoiceEvent = typeof eventType === 'string' && eventType.startsWith('invoice.');
    const eventIdentity = invoiceEvent
      ? data.id
        || data.transaction?.reference
        || data.transaction_reference
        || data.reference
        || data.transaction?.id
        || data.transaction_id
      : data.id || data.reference || data.subscription_code || data.subscription?.subscription_code;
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
        p_cancelled_at: eventType === 'subscription.disable' ? new Date().toISOString() : null,
        p_event_key: eventKey
      });
      if (error) throw new Error(`Could not update the Paystack subscription: ${error.message}`);
    } else if (eventType === 'refund.processed' || eventType === 'refund.failed') {
      const transactionReference = data.transaction?.reference
        || data.transaction_reference
        || data.reference;
      const transactionId = data.transaction?.id || data.transaction_id;
      let orderQuery = admin.from('orders')
        .select('id, user_id, charge_amount_minor_units, refund_status')
        .limit(1);
      if (typeof transactionReference === 'string') {
        orderQuery = orderQuery.eq('paystack_reference', transactionReference);
      } else if (Number.isInteger(transactionId)) {
        orderQuery = orderQuery.eq('paystack_transaction_id', transactionId);
      } else {
        throw new Error('Refund event is missing its transaction reference.');
      }

      const { data: order, error: orderError } = await orderQuery.maybeSingle();
      if (orderError) throw new Error(`Could not find the refunded payment: ${orderError.message}`);
      if (!order) throw new Error('No Boardie order matches the Paystack refund event.');

      const refundAmount = data.amount === undefined ? null : Number(data.amount);
      const isFullRefund = refundAmount === null
        || refundAmount === Number(order.charge_amount_minor_units);
      const refundStatus = !isFullRefund
        ? 'unknown'
        : eventType === 'refund.processed'
          ? 'processed'
          : 'failed';
      const refundUpdate = await admin.from('orders')
        .update({
          refund_status: refundStatus,
          paystack_refund_id: data.id === undefined ? null : String(data.id),
          refund_amount_minor_units: refundAmount,
          refunded_at: refundStatus === 'processed' ? new Date().toISOString() : null
        })
        .eq('id', order.id)
        .in('refund_status', ['processing', 'pending', 'unknown', 'none'])
        .select('id')
        .maybeSingle();
      if (refundUpdate.error) throw new Error(`Could not update the refund state: ${refundUpdate.error.message}`);

      const { data: auditRecord, error: auditLookupError } = await admin.from('admin_action_audit')
        .select('id, details')
        .eq('action', 'refund_full')
        .contains('details', { order_id: order.id })
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (auditLookupError) throw new Error(`Could not update the refund audit trail: ${auditLookupError.message}`);
      if (auditRecord) {
        const { error: auditUpdateError } = await admin.from('admin_action_audit')
          .update({
            status: refundStatus === 'unknown' ? 'requires_review' : refundStatus === 'failed' ? 'failed' : 'completed',
            details: { ...auditRecord.details, refund_status: refundStatus },
            error_message: refundStatus === 'unknown' ? 'Paystack reported a refund amount that does not match the full payment.' : null,
            completed_at: new Date().toISOString()
          })
          .eq('id', auditRecord.id);
        if (auditUpdateError) throw new Error(`Could not update the refund audit trail: ${auditUpdateError.message}`);
      }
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
