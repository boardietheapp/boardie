const PAYSTACK_API = 'https://api.paystack.co';

function getPaystackSecret() {
  const secret = Deno.env.get('PAYSTACK_SECRET_KEY');
  if (!secret) throw new Error('Paystack is not configured on the server.');
  return secret;
}

/**
 * @param {string} path
 * @param {string} [method]
 * @param {Record<string, unknown>} [body]
 */
export async function paystackRequest(path, method = 'GET', body = undefined) {
  const response = await fetch(`${PAYSTACK_API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${getPaystackSecret()}`,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(12000)
  });

  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.status) {
    const message = typeof payload?.message === 'string'
      ? payload.message
      : `Paystack returned HTTP ${response.status}.`;
    throw new Error(message);
  }
  return payload.data;
}

export async function verifyAndCompletePayment(admin, reference) {
  const { data: order, error: orderError } = await admin
    .from('orders')
    .select('id, user_id, product_id, amount_usd_cents, charge_amount_minor_units, currency, status, paystack_plan_code')
    .eq('paystack_reference', reference)
    .maybeSingle();

  if (orderError) throw new Error(`Could not load the payment order: ${orderError.message}`);
  if (!order) throw new Error('No matching payment order was found.');
  if (order.status === 'paid') return { order, alreadyCompleted: true };
  if (order.status !== 'pending') throw new Error('This payment order is not pending.');

  const transaction = await paystackRequest(
    `/transaction/verify/${encodeURIComponent(reference)}`
  );
  const metadata = transaction.metadata || {};
  const email = transaction.customer?.email?.toLowerCase();
  const { data: authData, error: authError } = await admin.auth.admin.getUserById(order.user_id);
  if (authError) throw new Error(`Could not verify the payment account: ${authError.message}`);
  const accountEmail = authData?.user?.email?.toLowerCase();

  if (
    transaction.status !== 'success' ||
    transaction.reference !== reference ||
    transaction.currency !== 'KES' ||
    transaction.amount !== Number(order.charge_amount_minor_units) ||
    metadata.order_id !== order.id ||
    metadata.user_id !== order.user_id ||
    metadata.product_id !== order.product_id ||
    !email ||
    !accountEmail ||
    email !== accountEmail
  ) {
    throw new Error('The Paystack transaction did not match the pending order.');
  }

  const paidAt = transaction.paid_at || transaction.paidAt;
  if (!paidAt || !Number.isFinite(Date.parse(paidAt))) {
    throw new Error('Paystack did not return a valid payment timestamp.');
  }

  const { error: completionError } = await admin.rpc('complete_paystack_order', {
    p_reference: reference,
    p_transaction_id: transaction.id,
    p_paid_at: new Date(paidAt).toISOString()
  });
  if (completionError) throw new Error(`Could not activate the paid plan: ${completionError.message}`);

  return { order, alreadyCompleted: false };
}
