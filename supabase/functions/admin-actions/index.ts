import { requireAdminUser } from '../_shared/admin.ts';
import { errorResponse, handleOptions, jsonResponse } from '../_shared/http.js';
import { paystackRequest } from '../_shared/paystack.js';
import { createAdminClient } from '../_shared/supabase.js';

const denoRuntime = globalThis as typeof globalThis & {
  Deno: { serve: (handler: (request: Request) => Response | Promise<Response>) => unknown };
};

type AdminClient = ReturnType<typeof createAdminClient>;

function isUuid(value: unknown): value is string {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function getReason(value: unknown) {
  return typeof value === 'string' && value.trim().length >= 8 && value.length <= 500
    ? value.trim()
    : null;
}

async function createAuditRecord(
  admin: AdminClient,
  actorId: string,
  targetUserId: string | null,
  action: string,
  reason: string,
  details: Record<string, unknown>
) {
  const { data, error } = await admin.from('admin_action_audit')
    .insert({
      actor_user_id: actorId,
      target_user_id: targetUserId,
      action,
      reason,
      status: 'initiated',
      details
    })
    .select('id')
    .single();
  if (error) throw new Error(`Could not create the admin audit record: ${error.message}`);
  return data.id;
}

async function updateAuditRecord(
  admin: AdminClient,
  auditId: string,
  status: 'completed' | 'failed' | 'requires_review',
  details: Record<string, unknown>,
  errorMessage: string | null = null
) {
  const { error } = await admin.from('admin_action_audit')
    .update({
      status,
      details,
      error_message: errorMessage,
      completed_at: new Date().toISOString()
    })
    .eq('id', auditId);
  if (error) throw new Error(`Could not update the admin audit record: ${error.message}`);
}

async function updateOrderRefund(admin: AdminClient, orderId: string, values: Record<string, unknown>) {
  const { data, error } = await admin.from('orders').update(values)
    .eq('id', orderId)
    .eq('refund_status', 'processing')
    .select('id')
    .maybeSingle();
  if (error) throw new Error(`Could not update the payment refund record: ${error.message}`);
  if (!data) throw new Error('The refund status changed before it could be reconciled.');
}

denoRuntime.Deno.serve(async (request: Request) => {
  const options = handleOptions(request);
  if (options) return options;
  if (request.method !== 'POST') return errorResponse('Method not allowed.', 405);

  const authorization = await requireAdminUser(request);
  if (authorization.response) return authorization.response;

  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return errorResponse('Invalid admin action.', 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return errorResponse('Invalid admin action.', 400);
  }

  const action = body.action;
  const reason = getReason(body.reason);
  if (!reason) return errorResponse('Provide an action reason between 8 and 500 characters.', 400);

  const isPlanAction = action === 'grant_free_plan' || action === 'revoke_admin_plan';
  const isCancelAction = action === 'cancel_subscription';
  const isRefundAction = action === 'refund_full';
  if (!isPlanAction && !isCancelAction && !isRefundAction) {
    return errorResponse('Unknown admin action.', 400);
  }

  const targetUserId = typeof body.targetUserId === 'string' ? body.targetUserId : '';
  if ((isPlanAction || isCancelAction) && !isUuid(targetUserId)) {
    return errorResponse('A valid target account is required.', 400);
  }
  const recordId = typeof body.recordId === 'string' ? body.recordId : '';
  if ((isRefundAction || isCancelAction) && !isUuid(recordId)) {
    return errorResponse('A valid billing record is required.', 400);
  }
  const tierKey = body.tierKey;
  if (isPlanAction && tierKey !== 'pro' && tierKey !== 'team') {
    return errorResponse('Choose Pro or Team.', 400);
  }

  const admin = createAdminClient();
  const actorId = authorization.user.id;

  try {
    if (isPlanAction) {
      const auditId = await createAuditRecord(
        admin,
        actorId,
        targetUserId,
        action,
        reason,
        { tier_key: tierKey }
      );
      const { error } = await admin.rpc('admin_set_free_plan', {
        p_actor_user_id: actorId,
        p_target_user_id: targetUserId,
        p_tier_key: tierKey,
        p_action: action === 'grant_free_plan' ? 'grant' : 'revoke',
        p_reason: reason,
        p_audit_id: auditId
      });
      if (error) {
        await updateAuditRecord(admin, auditId, 'failed', { tier_key: tierKey }, error.message);
        return errorResponse(error.message, 409);
      }
      return jsonResponse({ action, auditId });
    }

    if (isCancelAction) {
      const { data: subscription, error: subscriptionError } = await admin
        .from('billing_subscriptions')
        .select('id, user_id, paystack_subscription_code, paystack_email_token, status, expires_at, admin_cancellation_requested_at')
        .eq('id', recordId)
        .eq('user_id', targetUserId)
        .maybeSingle();
      if (subscriptionError) throw new Error(`Could not load the subscription: ${subscriptionError.message}`);
      if (!subscription) return errorResponse('Subscription not found for this account.', 404);
      if (!['active', 'past_due'].includes(subscription.status)
          || !subscription.paystack_subscription_code
          || !subscription.paystack_email_token
          || (subscription.expires_at && Date.parse(subscription.expires_at) <= Date.now())) {
        return errorResponse('This subscription cannot be cancelled from the admin console.', 409);
      }

      const auditId = await createAuditRecord(
        admin,
        actorId,
        targetUserId,
        action,
        reason,
        { subscription_id: subscription.id, outcome: 'stopping_renewal' }
      );
      const { data: claimedSubscription, error: claimError } = await admin.from('billing_subscriptions')
        .update({ admin_cancellation_requested_at: new Date().toISOString() })
        .eq('id', subscription.id)
        .eq('user_id', targetUserId)
        .in('status', ['active', 'past_due'])
        .is('admin_cancellation_requested_at', null)
        .select('id')
        .maybeSingle();
      if (claimError || !claimedSubscription) {
        const message = claimError?.message || 'A cancellation request already requires review.';
        await updateAuditRecord(admin, auditId, 'failed', { subscription_id: subscription.id }, message);
        return errorResponse('This subscription is already being cancelled or requires review.', 409);
      }

      try {
        await paystackRequest('/subscription/disable', 'POST', {
          code: subscription.paystack_subscription_code,
          token: subscription.paystack_email_token
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Paystack cancellation outcome could not be confirmed.';
        await updateAuditRecord(admin, auditId, 'requires_review', { subscription_id: subscription.id }, message);
        return errorResponse('Paystack could not confirm cancellation. Review the audit record before retrying.', 502);
      }

      const { error: updateError } = await admin.rpc('update_paystack_subscription', {
        p_subscription_code: subscription.paystack_subscription_code,
        p_status: 'non-renewing',
        p_next_payment_at: null,
        p_cancelled_at: new Date().toISOString()
      });
      if (updateError) {
        const message = `Paystack stopped renewal, but Boardie could not update billing status: ${updateError.message}`;
        await updateAuditRecord(admin, auditId, 'requires_review', { subscription_id: subscription.id }, message);
        return errorResponse(message, 502);
      }

      await updateAuditRecord(
        admin,
        auditId,
        'completed',
        { subscription_id: subscription.id, access_until: subscription.expires_at }
      );
      return jsonResponse({ action, auditId, status: 'non-renewing', accessUntil: subscription.expires_at });
    }

    const { data: order, error: orderError } = await admin.from('orders')
      .select('id, user_id, paystack_reference, paystack_transaction_id, status, charge_amount_minor_units, refund_status')
      .eq('id', recordId)
      .eq('user_id', targetUserId)
      .maybeSingle();
    if (orderError) throw new Error(`Could not load the payment order: ${orderError.message}`);
    if (!order) return errorResponse('Payment order not found for this account.', 404);
    if (order.status !== 'paid' || !order.paystack_reference || !order.paystack_transaction_id
        || !order.charge_amount_minor_units || !['none', 'failed'].includes(order.refund_status)) {
      return errorResponse('This payment is not eligible for a full refund or requires review.', 409);
    }

    const auditId = await createAuditRecord(
      admin,
      actorId,
      targetUserId,
      action,
      reason,
      { order_id: order.id, refund_scope: 'full' }
    );
    const { data: claimedOrder, error: claimError } = await admin.from('orders')
      .update({
        refund_status: 'processing',
        paystack_refund_id: null,
        refund_amount_minor_units: null,
        refund_requested_at: new Date().toISOString(),
        refunded_at: null
      })
      .eq('id', order.id)
      .eq('status', 'paid')
      .in('refund_status', ['none', 'failed'])
      .select('id')
      .maybeSingle();
    if (claimError || !claimedOrder) {
      const message = claimError?.message || 'Another refund request already claimed this payment.';
      await updateAuditRecord(admin, auditId, 'failed', { order_id: order.id }, message);
      return errorResponse('This payment is already being refunded or requires review.', 409);
    }

    let refund;
    try {
      refund = await paystackRequest('/refund', 'POST', {
        transaction: order.paystack_reference
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Paystack refund outcome could not be confirmed.';
      try {
        await updateOrderRefund(admin, order.id, { refund_status: 'unknown' });
        await updateAuditRecord(admin, auditId, 'requires_review', { order_id: order.id }, message);
      } catch (auditError) {
        console.error('Could not persist an uncertain refund result:', auditError);
      }
      return errorResponse('Paystack could not confirm the refund. Review the audit record before retrying.', 502);
    }

    const refundStatus = refund?.status;
    if (!['pending', 'processing', 'processed', 'failed'].includes(refundStatus)
        || refund?.id === undefined
        || (refund.amount !== undefined && Number(refund.amount) !== Number(order.charge_amount_minor_units))) {
      const message = 'Paystack returned an unexpected full-refund response.';
      try {
        await updateOrderRefund(admin, order.id, {
          refund_status: 'unknown',
          paystack_refund_id: refund?.id === undefined ? null : String(refund.id)
        });
        await updateAuditRecord(admin, auditId, 'requires_review', { order_id: order.id }, message);
      } catch (auditError) {
        console.error('Could not persist an unexpected refund result:', auditError);
      }
      return errorResponse('The refund response needs manual review. Do not retry until it is reconciled.', 502);
    }

    const refundedAt = refundStatus === 'processed' ? new Date().toISOString() : null;
    try {
      await updateOrderRefund(admin, order.id, {
        refund_status: refundStatus,
        paystack_refund_id: String(refund.id),
        refund_amount_minor_units: Number(refund.amount ?? order.charge_amount_minor_units),
        refunded_at: refundedAt
      });
      await updateAuditRecord(admin, auditId, refundStatus === 'failed' ? 'failed' : 'completed', {
        order_id: order.id,
        refund_id: String(refund.id),
        refund_status: refundStatus,
        refund_scope: 'full'
      }, refundStatus === 'failed' ? 'Paystack reported that the refund failed.' : null);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Refund was accepted but could not be recorded.';
      try {
        await updateAuditRecord(admin, auditId, 'requires_review', { order_id: order.id }, message);
      } catch (auditError) {
        console.error('Could not persist refund reconciliation state:', auditError);
      }
      return errorResponse('Paystack accepted the refund, but Boardie could not record it. Review the audit record.', 502);
    }
    return jsonResponse({ action, auditId, refundStatus });
  } catch (error) {
    console.error('Admin action failed:', error);
    const message = error instanceof Error ? error.message : 'Could not complete admin action.';
    return errorResponse(message, 500);
  }
});
