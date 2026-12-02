ALTER TABLE public.entitlements
  ADD COLUMN grant_source text,
  ADD COLUMN granted_by uuid REFERENCES auth.users(id) ON DELETE SET NULL;

ALTER TABLE public.entitlements
  ADD CONSTRAINT entitlements_grant_source_valid
  CHECK (grant_source IS NULL OR grant_source IN ('admin'));

CREATE OR REPLACE FUNCTION public.clear_admin_grant_on_paid_entitlement()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $function$
BEGIN
  IF NEW.source_order_id IS NOT NULL THEN
    NEW.grant_source := NULL;
    NEW.granted_by := NULL;
  END IF;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER entitlements_clear_admin_grant_on_payment
BEFORE INSERT OR UPDATE OF source_order_id ON public.entitlements
FOR EACH ROW
EXECUTE FUNCTION public.clear_admin_grant_on_paid_entitlement();

ALTER TABLE public.orders
  ADD COLUMN refund_status text NOT NULL DEFAULT 'none',
  ADD COLUMN paystack_refund_id text,
  ADD COLUMN refund_amount_minor_units bigint,
  ADD COLUMN refund_requested_at timestamptz,
  ADD COLUMN refunded_at timestamptz,
  ADD CONSTRAINT orders_refund_status_valid
    CHECK (refund_status IN ('none', 'processing', 'pending', 'processed', 'failed', 'unknown')),
  ADD CONSTRAINT orders_refund_amount_nonnegative
    CHECK (refund_amount_minor_units IS NULL OR refund_amount_minor_units >= 0);

ALTER TABLE public.billing_subscriptions
  ADD COLUMN admin_cancellation_requested_at timestamptz;

CREATE TABLE public.admin_action_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id uuid NOT NULL,
  target_user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  action text NOT NULL,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'completed'
    CHECK (status IN ('initiated', 'completed', 'failed', 'requires_review')),
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

ALTER TABLE public.admin_action_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.admin_action_audit FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.admin_action_audit TO service_role;

CREATE TABLE public.site_metric_buckets (
  month date NOT NULL CHECK (month = date_trunc('month', month)::date),
  route text NOT NULL CHECK (route IN ('home', 'features', 'how-it-works', 'pricing', 'legal', 'studio', 'other')),
  metric text NOT NULL CHECK (metric IN ('page_view', 'lcp', 'inp', 'cls')),
  bucket smallint NOT NULL,
  sample_count bigint NOT NULL DEFAULT 0 CHECK (sample_count >= 0),
  PRIMARY KEY (month, route, metric, bucket),
  CHECK (
    (metric = 'page_view' AND bucket = 0)
    OR (metric IN ('lcp', 'inp', 'cls') AND bucket BETWEEN 0 AND 2)
  )
);

ALTER TABLE public.site_metric_buckets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.site_metric_buckets FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.site_metric_buckets TO service_role;

CREATE OR REPLACE FUNCTION public.record_site_metric(
  p_route text,
  p_metric text,
  p_bucket smallint
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
BEGIN
  IF p_route IS NULL OR p_route NOT IN ('home', 'features', 'how-it-works', 'pricing', 'legal', 'studio', 'other') THEN
    RAISE EXCEPTION 'Invalid site metric route';
  END IF;

  IF NOT (
    (p_metric = 'page_view' AND p_bucket = 0)
    OR (p_metric IN ('lcp', 'inp', 'cls') AND p_bucket BETWEEN 0 AND 2)
  ) THEN
    RAISE EXCEPTION 'Invalid site metric bucket';
  END IF;
  IF p_metric IS NULL OR p_bucket IS NULL THEN
    RAISE EXCEPTION 'Invalid site metric bucket';
  END IF;

  INSERT INTO public.site_metric_buckets (month, route, metric, bucket, sample_count)
  VALUES (
    date_trunc('month', timezone('utc', now()))::date,
    p_route,
    p_metric,
    p_bucket,
    1
  )
  ON CONFLICT (month, route, metric, bucket)
  DO UPDATE SET sample_count = public.site_metric_buckets.sample_count + 1;
END;
$function$;

REVOKE ALL ON FUNCTION public.record_site_metric(text, text, smallint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_site_metric(text, text, smallint) TO service_role;

CREATE OR REPLACE FUNCTION public.admin_set_free_plan(
  p_actor_user_id uuid,
  p_target_user_id uuid,
  p_tier_key text,
  p_action text,
  p_reason text,
  p_audit_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_free_entitlement public.entitlements%ROWTYPE;
BEGIN
  IF p_actor_user_id IS NULL OR p_target_user_id IS NULL OR p_audit_id IS NULL
     OR p_tier_key IS NULL OR p_tier_key NOT IN ('pro', 'team')
     OR p_action IS NULL OR p_action NOT IN ('grant', 'revoke') THEN
    RAISE EXCEPTION 'Invalid plan action';
  END IF;
  IF p_reason IS NULL OR length(btrim(p_reason)) < 8 OR length(p_reason) > 500 THEN
    RAISE EXCEPTION 'A reason between 8 and 500 characters is required';
  END IF;

  SELECT * INTO v_free_entitlement
  FROM public.entitlements
  WHERE user_id = p_target_user_id
    AND tier_key = 'free'
    AND status = 'active'
    AND (expires_at IS NULL OR expires_at > now())
  FOR UPDATE;

  IF p_action = 'grant' THEN
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Only an account on the free plan can be upgraded';
    END IF;

    IF EXISTS (
      SELECT 1 FROM public.entitlements
      WHERE user_id = p_target_user_id
        AND tier_key IN ('pro', 'team')
        AND status = 'active'
        AND (expires_at IS NULL OR expires_at > now())
    ) OR EXISTS (
      SELECT 1 FROM public.billing_subscriptions
      WHERE user_id = p_target_user_id
        AND status IN ('pending', 'active', 'past_due', 'non-renewing')
        AND (status = 'pending' OR expires_at IS NULL OR expires_at > now())
    ) THEN
      RAISE EXCEPTION 'Only free accounts without paid access can be upgraded';
    END IF;

    UPDATE public.entitlements
    SET status = 'inactive'
    WHERE id = v_free_entitlement.id;

    INSERT INTO public.entitlements (
      user_id, tier_key, product_id, source_order_id, status,
      granted_at, expires_at, grant_source, granted_by
    )
    VALUES (
      p_target_user_id,
      p_tier_key,
      CASE p_tier_key WHEN 'pro' THEN 'pro_annual' ELSE 'team_annual' END,
      NULL,
      'active',
      now(),
      NULL,
      'admin',
      p_actor_user_id
    )
    ON CONFLICT (user_id, tier_key) DO UPDATE SET
      product_id = EXCLUDED.product_id,
      source_order_id = NULL,
      status = 'active',
      granted_at = now(),
      expires_at = NULL,
      grant_source = 'admin',
      granted_by = p_actor_user_id;

    UPDATE public.admin_action_audit
    SET status = 'completed',
        details = jsonb_build_object('tier_key', p_tier_key, 'duration', 'until_revoked'),
        completed_at = now()
    WHERE id = p_audit_id
      AND actor_user_id = p_actor_user_id
      AND target_user_id = p_target_user_id
      AND status = 'initiated';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Admin action audit record was not found';
    END IF;
  ELSE
    UPDATE public.entitlements
    SET status = 'inactive'
    WHERE user_id = p_target_user_id
      AND tier_key = p_tier_key
      AND grant_source = 'admin'
      AND status = 'active';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'No active admin-granted plan access was found to revoke';
    END IF;

    UPDATE public.entitlements
    SET status = 'active', expires_at = NULL
    WHERE user_id = p_target_user_id
      AND tier_key = 'free';

    UPDATE public.admin_action_audit
    SET status = 'completed',
        details = jsonb_build_object('tier_key', p_tier_key),
        completed_at = now()
    WHERE id = p_audit_id
      AND actor_user_id = p_actor_user_id
      AND target_user_id = p_target_user_id
      AND status = 'initiated';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Admin action audit record was not found';
    END IF;
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_set_free_plan(uuid, uuid, text, text, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_free_plan(uuid, uuid, text, text, text, uuid) TO service_role;

CREATE EXTENSION IF NOT EXISTS pg_cron;

SELECT cron.schedule(
  'prune-site-metric-buckets',
  '0 3 1 * *',
  $job$
    DELETE FROM public.site_metric_buckets
    WHERE month < date_trunc('month', now() AT TIME ZONE 'utc')::date - interval '12 months';
  $job$
);
