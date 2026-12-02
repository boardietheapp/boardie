import { errorResponse, handleOptions, jsonResponse } from '../_shared/http.js';
import { verifyAndCompletePayment } from '../_shared/paystack.js';
import { createAdminClient, getAuthenticatedUser } from '../_shared/supabase.js';

Deno.serve(async (request) => {
  const options = handleOptions(request);
  if (options) return options;
  if (request.method !== 'POST') return errorResponse('Method not allowed.', 405);

  const { user, error: authError } = await getAuthenticatedUser(request);
  if (!user) return errorResponse(authError, 401);

  let body;
  try {
    body = await request.json();
  } catch {
    return errorResponse('Invalid payment verification request.', 400);
  }

  const reference = body?.reference;
  if (typeof reference !== 'string' || !/^boardie_[a-f0-9]{32}$/.test(reference)) {
    return errorResponse('Invalid payment reference.', 400);
  }

  try {
    const admin = createAdminClient();
    const { data: order, error: orderError } = await admin
      .from('orders')
      .select('user_id, status')
      .eq('paystack_reference', reference)
      .maybeSingle();

    if (orderError) throw new Error(`Could not load the payment order: ${orderError.message}`);
    if (!order || order.user_id !== user.id) return errorResponse('Payment order not found.', 404);
    if (order.status === 'paid') return jsonResponse({ status: 'success' });

    await verifyAndCompletePayment(admin, reference);
    return jsonResponse({ status: 'success' });
  } catch (error) {
    console.error('Could not verify Paystack payment:', error);
    const message = error instanceof Error ? error.message : 'Payment verification failed.';
    return errorResponse(message, 400);
  }
});
