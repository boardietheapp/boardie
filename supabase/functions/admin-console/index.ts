import { requireAdminUser } from '../_shared/admin.ts';
import { errorResponse, handleOptions, jsonResponse } from '../_shared/http.js';
import { createAdminClient } from '../_shared/supabase.js';

const USERS_PER_PAGE = 50;

type ProfileRow = { id: string; full_name: string | null; role: string | null };
type EntitlementRow = {
  id: string;
  user_id: string;
  tier_key: string;
  status: string;
  expires_at: string | null;
  granted_at: string | null;
  grant_source: string | null;
};
type SubscriptionRow = {
  user_id: string;
  status: string;
  next_payment_at: string | null;
  expires_at: string | null;
  created_at: string;
};
type BillingOrderRow = {
  id: string;
  user_id: string;
  product_id: string;
  status: string;
  currency: string;
  charge_amount_minor_units: number | null;
  paid_at: string | null;
  created_at: string;
  refund_status: string;
  refund_amount_minor_units: number | null;
  refunded_at: string | null;
};
type BillingSubscriptionRow = {
  id: string;
  user_id: string;
  product_id: string;
  status: string;
  next_payment_at: string | null;
  expires_at: string | null;
  created_at: string;
  admin_cancellation_requested_at: string | null;
};
type AuthUser = {
  id: string;
  email?: string | null;
  user_metadata?: { full_name?: string };
  created_at: string;
  last_sign_in_at?: string | null;
};

const denoRuntime = globalThis as typeof globalThis & {
  Deno: { serve: (handler: (request: Request) => Response | Promise<Response>) => unknown };
};

function isValidMonth(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-01$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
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
      return errorResponse('Invalid admin request.', 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return errorResponse('Invalid admin request.', 400);
  }

  const view = body.view;
  const page = typeof body.page === 'number' && Number.isInteger(body.page)
    ? Math.max(1, Math.min(body.page, 1000))
    : 1;
  const admin = createAdminClient();

  try {
    if (view === 'overview') {
      const now = new Date().toISOString();
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      const [profiles, newProfiles, subscriptions, supportRequests] = await Promise.all([
        admin.from('profiles').select('id', { count: 'exact', head: true }),
        admin.from('profiles').select('id', { count: 'exact', head: true }).gte('created_at', thirtyDaysAgo),
        admin.from('billing_subscriptions')
          .select('id', { count: 'exact', head: true })
          .in('status', ['active', 'past_due', 'non-renewing'])
          .or(`expires_at.is.null,expires_at.gt.${now}`),
        admin.from('support_requests').select('id', { count: 'exact', head: true })
      ]);

      const queryError = profiles.error || newProfiles.error || subscriptions.error || supportRequests.error;
      if (queryError) throw new Error(`Could not load admin overview: ${queryError.message}`);

      return jsonResponse({
        view,
        accounts: profiles.count || 0,
        newAccountsLast30Days: newProfiles.count || 0,
        currentPaidSubscriptions: subscriptions.count || 0,
        supportRequests: supportRequests.count || 0
      });
    }

    if (view === 'analytics') {
      const currentMonth = new Date();
      currentMonth.setUTCDate(1);
      const defaultEndMonth = currentMonth.toISOString().slice(0, 10);
      currentMonth.setUTCMonth(currentMonth.getUTCMonth() - 12);
      const startMonth = body.startMonth ?? currentMonth.toISOString().slice(0, 10);
      const endMonth = body.endMonth ?? defaultEndMonth;
      if (!isValidMonth(startMonth) || !isValidMonth(endMonth) || startMonth > endMonth) {
        return errorResponse('Choose a valid analytics month range.', 400);
      }
      const [startYear, startMonthNumber] = startMonth.slice(0, 7).split('-').map(Number);
      const [endYear, endMonthNumber] = endMonth.slice(0, 7).split('-').map(Number);
      if ((endYear - startYear) * 12 + endMonthNumber - startMonthNumber > 12) {
        return errorResponse('Analytics exports are limited to 13 months.', 400);
      }

      const { data, error } = await admin.from('site_metric_buckets')
        .select('month, route, metric, bucket, sample_count')
        .gte('month', startMonth)
        .lte('month', endMonth)
        .order('month')
        .order('route')
        .order('metric')
        .order('bucket')
        .range(0, 9999);
      if (error) throw new Error(`Could not load site analytics: ${error.message}`);
      return jsonResponse({ view, startMonth, endMonth, rows: data || [] });
    }

    if (view === 'users') {
      const { data: authData, error: authListError } = await admin.auth.admin.listUsers({
        page,
        perPage: USERS_PER_PAGE
      });
      if (authListError) throw new Error(`Could not load accounts: ${authListError.message}`);

      const authUsers: AuthUser[] = authData.users || [];
      const userIds = authUsers.map((authUser) => authUser.id);
      if (userIds.length === 0) return jsonResponse({ view, page, hasMore: false, users: [] });

      const [profiles, entitlements, subscriptions] = await Promise.all([
        admin.from('profiles').select('id, full_name, role').in('id', userIds),
        admin.from('entitlements')
          .select('id, user_id, tier_key, status, expires_at, granted_at, grant_source')
          .in('user_id', userIds)
          .in('tier_key', ['pro', 'team'])
          .order('granted_at', { ascending: false, nullsFirst: false })
          .order('id', { ascending: false }),
        admin.from('billing_subscriptions')
          .select('user_id, status, next_payment_at, expires_at, created_at')
          .in('user_id', userIds)
          .order('created_at', { ascending: false })
      ]);

      const queryError = profiles.error || entitlements.error || subscriptions.error;
      if (queryError) throw new Error(`Could not load account details: ${queryError.message}`);

      const profilesById = new Map<string, ProfileRow>();
      for (const profile of profiles.data || []) profilesById.set(profile.id, profile);
      const entitlementsById = new Map<string, EntitlementRow>();
      for (const entitlement of entitlements.data || []) {
        if (entitlementsById.has(entitlement.user_id)) continue;
        const hasCurrentPaidEntitlement = entitlement.status === 'active'
          && (!entitlement.expires_at || Date.parse(entitlement.expires_at) > Date.now());
        entitlementsById.set(entitlement.user_id, hasCurrentPaidEntitlement
          ? entitlement
          : { ...entitlement, tier_key: 'free', expires_at: null, grant_source: null });
      }

      const subscriptionsById = new Map<string, SubscriptionRow>();
      for (const subscription of subscriptions.data || []) {
        if (!subscriptionsById.has(subscription.user_id)) {
          subscriptionsById.set(subscription.user_id, subscription);
        }
      }
      const usersWithCurrentSubscription = new Set(
        (subscriptions.data || [])
          .filter((subscription: SubscriptionRow) =>
            ['pending', 'active', 'past_due', 'non-renewing'].includes(subscription.status)
            && (subscription.status === 'pending'
              || !subscription.expires_at
              || Date.parse(subscription.expires_at) > Date.now())
          )
          .map((subscription: SubscriptionRow) => subscription.user_id)
      );

      return jsonResponse({
        view,
        page,
        hasMore: authUsers.length === USERS_PER_PAGE,
        users: authUsers.map((authUser) => {
          const profile = profilesById.get(authUser.id);
          const entitlement = entitlementsById.get(authUser.id);
          const subscription = subscriptionsById.get(authUser.id);
          return {
            id: authUser.id,
            email: authUser.email || '',
            name: profile?.full_name || authUser.user_metadata?.full_name || '',
            role: profile?.role || 'creator',
            createdAt: authUser.created_at,
            lastSignInAt: authUser.last_sign_in_at,
            plan: entitlement?.tier_key || 'free',
            planExpiresAt: entitlement?.expires_at || null,
            grantSource: entitlement?.grant_source || null,
            canGrantPlan: (!entitlement || entitlement.tier_key === 'free')
              && !usersWithCurrentSubscription.has(authUser.id),
            subscriptionStatus: subscription?.status || null,
            nextPaymentAt: subscription?.next_payment_at || null
          };
        })
      });
    }

    if (view === 'billing') {
      const from = (page - 1) * USERS_PER_PAGE;
      const to = from + USERS_PER_PAGE - 1;
      const [orders, subscriptions] = await Promise.all([
        admin.from('orders')
          .select('id, user_id, product_id, status, currency, charge_amount_minor_units, paid_at, created_at, refund_status, refund_amount_minor_units, refunded_at')
          .order('created_at', { ascending: false })
          .range(from, to),
        admin.from('billing_subscriptions')
          .select('id, user_id, product_id, status, next_payment_at, expires_at, created_at, admin_cancellation_requested_at')
          .order('created_at', { ascending: false })
          .range(from, to)
      ]);
      const queryError = orders.error || subscriptions.error;
      if (queryError) throw new Error(`Could not load billing records: ${queryError.message}`);

      const userIds = [...new Set([
        ...(orders.data || []).map((order: BillingOrderRow) => order.user_id),
        ...(subscriptions.data || []).map((subscription: BillingSubscriptionRow) => subscription.user_id)
      ])];
      const users = await Promise.all(userIds.map(async (userId) => {
        const { data, error } = await admin.auth.admin.getUserById(userId);
        if (error) throw new Error(`Could not load billing account details: ${error.message}`);
        return [userId, data.user?.email || ''] as const;
      }));
      const emailsById = new Map(users);

      return jsonResponse({
        view,
        page,
        hasMoreOrders: (orders.data || []).length === USERS_PER_PAGE,
        hasMoreSubscriptions: (subscriptions.data || []).length === USERS_PER_PAGE,
        orders: (orders.data || []).map((order: BillingOrderRow) => ({
          ...order,
          email: emailsById.get(order.user_id) || ''
        })),
        subscriptions: (subscriptions.data || []).map((subscription: BillingSubscriptionRow) => ({
          ...subscription,
          email: emailsById.get(subscription.user_id) || ''
        }))
      });
    }

    if (view === 'audit') {
      const from = (page - 1) * USERS_PER_PAGE;
      const to = from + USERS_PER_PAGE - 1;
      const { data, error } = await admin.from('admin_action_audit')
        .select('id, actor_user_id, target_user_id, action, reason, status, details, error_message, created_at, completed_at')
        .order('created_at', { ascending: false })
        .range(from, to);
      if (error) throw new Error(`Could not load admin activity: ${error.message}`);
      return jsonResponse({
        view,
        page,
        hasMore: (data || []).length === USERS_PER_PAGE,
        actions: data || []
      });
    }

    if (view === 'support') {
      const from = (page - 1) * USERS_PER_PAGE;
      const to = from + USERS_PER_PAGE - 1;
      const { data, error } = await admin
        .from('support_requests')
        .select('id, name, email, topic, message, created_at')
        .order('created_at', { ascending: false })
        .range(from, to);
      if (error) throw new Error(`Could not load support requests: ${error.message}`);

      return jsonResponse({
        view,
        page,
        hasMore: (data || []).length === USERS_PER_PAGE,
        requests: data || []
      });
    }

    return errorResponse('Unknown admin view.', 400);
  } catch (error) {
    console.error('Admin console request failed:', error);
    const message = error instanceof Error ? error.message : 'Could not load admin data.';
    return errorResponse(message, 500);
  }
});
