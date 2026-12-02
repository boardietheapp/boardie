ALTER TABLE public.billing_subscriptions
  ADD COLUMN IF NOT EXISTS last_paystack_event_key text;

DROP FUNCTION IF EXISTS public.update_paystack_subscription(text, text, timestamptz, timestamptz);

CREATE OR REPLACE FUNCTION public.update_paystack_subscription(
  p_subscription_code text,
  p_status text,
  p_next_payment_at timestamptz,
  p_cancelled_at timestamptz DEFAULT NULL,
  p_event_key text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_subscription public.billing_subscriptions%ROWTYPE;
  v_tier_key text;
  v_billing_interval text;
  v_paid_through timestamptz;
BEGIN
  SELECT * INTO v_subscription
  FROM public.billing_subscriptions
  WHERE paystack_subscription_code = p_subscription_code
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No billing subscription found for Paystack subscription';
  END IF;

  IF p_event_key IS NOT NULL AND v_subscription.last_paystack_event_key = p_event_key THEN
    RETURN;
  END IF;

  IF p_status = 'active' THEN
    SELECT product.tier_key, product.billing_interval
    INTO v_tier_key, v_billing_interval
    FROM public.products product
    WHERE product.id = v_subscription.product_id;

    IF NOT FOUND
       OR v_tier_key NOT IN ('pro', 'team')
       OR v_billing_interval NOT IN ('monthly', 'annually') THEN
      RAISE EXCEPTION 'Subscription product is not an active paid plan';
    END IF;

    v_paid_through := CASE
      WHEN p_next_payment_at > now() THEN p_next_payment_at
      ELSE GREATEST(COALESCE(v_subscription.expires_at, now()), now())
        + CASE
            WHEN v_billing_interval = 'annually' THEN interval '1 year'
            ELSE interval '1 month'
          END
    END;

    UPDATE public.billing_subscriptions
    SET status = p_status,
        next_payment_at = CASE
          WHEN p_next_payment_at > now() THEN p_next_payment_at
          ELSE v_paid_through
        END,
        expires_at = v_paid_through,
        cancelled_at = NULL,
        last_paystack_event_key = p_event_key,
        updated_at = now()
    WHERE id = v_subscription.id;

    UPDATE public.entitlements
    SET status = 'active',
        expires_at = v_paid_through
    WHERE user_id = v_subscription.user_id
      AND tier_key = v_tier_key
      AND source_order_id = v_subscription.source_order_id;
  ELSE
    UPDATE public.billing_subscriptions
    SET status = p_status,
        next_payment_at = COALESCE(p_next_payment_at, next_payment_at),
        cancelled_at = COALESCE(p_cancelled_at, cancelled_at),
        last_paystack_event_key = p_event_key,
        updated_at = now()
    WHERE id = v_subscription.id;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.update_paystack_subscription(text, text, timestamptz, timestamptz, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_paystack_subscription(text, text, timestamptz, timestamptz, text) TO service_role;
