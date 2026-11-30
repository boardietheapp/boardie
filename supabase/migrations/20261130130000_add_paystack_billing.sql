ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS charge_amount_minor_units bigint,
  ADD COLUMN IF NOT EXISTS display_currency text NOT NULL DEFAULT 'USD',
  ADD COLUMN IF NOT EXISTS display_amount_minor_units bigint,
  ADD COLUMN IF NOT EXISTS fx_rate numeric(18, 8),
  ADD COLUMN IF NOT EXISTS paystack_plan_code text,
  ADD COLUMN IF NOT EXISTS paystack_subscription_code text,
  ADD COLUMN IF NOT EXISTS paystack_transaction_id bigint;

ALTER TABLE public.orders
  ADD CONSTRAINT orders_charge_amount_positive
    CHECK (charge_amount_minor_units IS NULL OR charge_amount_minor_units > 0),
  ADD CONSTRAINT orders_display_currency_iso
    CHECK (display_currency ~ '^[A-Z]{3}$');

CREATE TABLE public.billing_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  product_id text NOT NULL REFERENCES public.products(id),
  source_order_id uuid REFERENCES public.orders(id) ON DELETE SET NULL,
  paystack_plan_code text NOT NULL UNIQUE,
  paystack_subscription_code text UNIQUE,
  paystack_customer_code text,
  paystack_email_token text,
  status text NOT NULL DEFAULT 'pending',
  currency text NOT NULL DEFAULT 'KES' CHECK (currency = 'KES'),
  amount_minor_units bigint NOT NULL CHECK (amount_minor_units > 0),
  base_amount_usd_cents integer NOT NULL CHECK (base_amount_usd_cents > 0),
  fx_rate numeric(18, 8) NOT NULL CHECK (fx_rate > 0),
  next_payment_at timestamptz,
  expires_at timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.billing_subscriptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.billing_subscriptions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.billing_subscriptions TO service_role;

CREATE TABLE public.paystack_webhook_events (
  event_key text PRIMARY KEY,
  event_type text NOT NULL,
  reference text,
  received_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.paystack_webhook_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.paystack_webhook_events FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.paystack_webhook_events TO service_role;

GRANT SELECT, INSERT, UPDATE ON TABLE public.orders TO service_role;

INSERT INTO public.products (
  id, name, description, billing_interval, is_active, sort_order, amount_usd_cents, tier_key
)
VALUES
  ('pro_monthly', 'Creator Pro Monthly', 'Creator Pro, billed monthly', 'monthly', true, 10, 1200, 'pro'),
  ('pro_annual', 'Creator Pro Annual', 'Creator Pro, billed annually', 'annually', true, 11, 12000, 'pro'),
  ('team_monthly', 'Studio Team Monthly', 'Studio Team, billed monthly', 'monthly', true, 20, 2900, 'team'),
  ('team_annual', 'Studio Team Annual', 'Studio Team, billed annually', 'annually', true, 21, 27600, 'team')
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  billing_interval = EXCLUDED.billing_interval,
  is_active = EXCLUDED.is_active,
  sort_order = EXCLUDED.sort_order,
  amount_usd_cents = EXCLUDED.amount_usd_cents,
  tier_key = EXCLUDED.tier_key;

CREATE OR REPLACE FUNCTION public.complete_paystack_order(
  p_reference text,
  p_transaction_id bigint,
  p_paid_at timestamptz
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_order public.orders%ROWTYPE;
  v_tier_key text;
  v_expires_at timestamptz;
  v_interval text;
BEGIN
  SELECT * INTO v_order
  FROM public.orders
  WHERE paystack_reference = p_reference
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No order found for Paystack reference';
  END IF;

  IF v_order.status = 'paid' THEN
    RETURN;
  END IF;

  IF v_order.status <> 'pending' THEN
    RAISE EXCEPTION 'Order is not pending';
  END IF;

  SELECT tier_key, billing_interval INTO v_tier_key, v_interval
  FROM public.products
  WHERE id = v_order.product_id AND is_active = true;

  IF NOT FOUND OR v_tier_key NOT IN ('pro', 'team') THEN
    RAISE EXCEPTION 'Order product is not an active paid plan';
  END IF;

  v_expires_at := COALESCE(
    p_paid_at + CASE WHEN v_interval = 'annually' THEN interval '1 year' ELSE interval '1 month' END,
    now() + interval '1 month'
  );

  UPDATE public.orders
  SET status = 'paid',
      paid_at = p_paid_at,
      paystack_transaction_id = p_transaction_id
  WHERE id = v_order.id;

  UPDATE public.entitlements
  SET status = 'inactive'
  WHERE user_id = v_order.user_id
    AND status = 'active'
    AND tier_key <> v_tier_key;

  INSERT INTO public.entitlements (
    user_id, tier_key, product_id, source_order_id, status, granted_at, expires_at
  )
  VALUES (
    v_order.user_id, v_tier_key, v_order.product_id, v_order.id, 'active', p_paid_at, v_expires_at
  )
  ON CONFLICT (user_id, tier_key) DO UPDATE SET
    product_id = EXCLUDED.product_id,
    source_order_id = EXCLUDED.source_order_id,
    status = 'active',
    granted_at = EXCLUDED.granted_at,
    expires_at = EXCLUDED.expires_at;

  INSERT INTO public.billing_subscriptions (
    user_id, product_id, source_order_id, paystack_plan_code,
    status, amount_minor_units, base_amount_usd_cents, fx_rate,
    expires_at, next_payment_at
  )
  VALUES (
    v_order.user_id, v_order.product_id, v_order.id, v_order.paystack_plan_code,
    'pending', v_order.charge_amount_minor_units, v_order.amount_usd_cents, v_order.fx_rate,
    v_expires_at, v_expires_at
  )
  ON CONFLICT (paystack_plan_code) DO NOTHING;
END;
$function$;

CREATE OR REPLACE FUNCTION public.register_paystack_subscription(
  p_plan_code text,
  p_subscription_code text,
  p_customer_code text,
  p_email_token text,
  p_status text,
  p_next_payment_at timestamptz
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_subscription public.billing_subscriptions%ROWTYPE;
BEGIN
  UPDATE public.billing_subscriptions
  SET paystack_subscription_code = p_subscription_code,
      paystack_customer_code = p_customer_code,
      paystack_email_token = p_email_token,
      status = p_status,
      next_payment_at = p_next_payment_at,
      expires_at = COALESCE(p_next_payment_at, expires_at),
      updated_at = now()
  WHERE paystack_plan_code = p_plan_code
  RETURNING * INTO v_subscription;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No billing subscription found for Paystack plan';
  END IF;

  UPDATE public.entitlements
  SET expires_at = v_subscription.expires_at
  WHERE user_id = v_subscription.user_id
    AND tier_key = (SELECT tier_key FROM public.products WHERE id = v_subscription.product_id)
    AND source_order_id = v_subscription.source_order_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.update_paystack_subscription(
  p_subscription_code text,
  p_status text,
  p_next_payment_at timestamptz,
  p_cancelled_at timestamptz DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_subscription public.billing_subscriptions%ROWTYPE;
BEGIN
  UPDATE public.billing_subscriptions
  SET status = p_status,
      next_payment_at = COALESCE(p_next_payment_at, next_payment_at),
      expires_at = COALESCE(p_next_payment_at, expires_at),
      cancelled_at = COALESCE(p_cancelled_at, cancelled_at),
      updated_at = now()
  WHERE paystack_subscription_code = p_subscription_code
  RETURNING * INTO v_subscription;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No billing subscription found for Paystack subscription';
  END IF;

  UPDATE public.entitlements
  SET expires_at = v_subscription.expires_at
  WHERE user_id = v_subscription.user_id
    AND tier_key = (SELECT tier_key FROM public.products WHERE id = v_subscription.product_id)
    AND source_order_id = v_subscription.source_order_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.complete_paystack_order(text, bigint, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.register_paystack_subscription(text, text, text, text, text, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.update_paystack_subscription(text, text, timestamptz, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_paystack_order(text, bigint, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.register_paystack_subscription(text, text, text, text, text, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.update_paystack_subscription(text, text, timestamptz, timestamptz) TO service_role;
