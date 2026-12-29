-- =========================================================================
-- MIGRATION: Fix Razorpay Payment ID Tracking, Idempotency & Reports topup_revenue
-- Date: 2026-12-29
-- IMPORTANT: DO NOT RUN AUTOMATICALLY ON PRODUCTION WITHOUT APPROVAL.
-- =========================================================================

-- 1. Add razorpay_payment_id column to topup_transactions for webhook idempotency
ALTER TABLE public.topup_transactions
  ADD COLUMN IF NOT EXISTS razorpay_payment_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_topup_transactions_razorpay_payment_id
  ON public.topup_transactions (razorpay_payment_id)
  WHERE razorpay_payment_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_package_transactions_payment_provider
  ON public.package_transactions (payment_provider);

-- 2. Update dev_mock_payment_fulfillment_v2 to record real payment_provider
--    (e.g. 'razorpay_live_pay_xxx') and guard against duplicate insertion
--    when both client callback and webhook fire.
CREATE OR REPLACE FUNCTION public.dev_mock_payment_fulfillment_v2(
  p_user_id UUID,
  p_package_type TEXT,
  p_package_status TEXT,
  p_package_start_date TIMESTAMPTZ,
  p_package_end_date TIMESTAMPTZ,
  p_agent_credits INTEGER,
  p_amount NUMERIC,
  p_coupon_code TEXT DEFAULT NULL,
  p_payment_provider TEXT DEFAULT 'simulated_rpc_backend'
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
  v_val RECORD;
  v_discount_amt NUMERIC := 0;
  v_payable_amt NUMERIC := p_amount;
  v_txn_id TEXT;
  v_final_end TIMESTAMPTZ := p_package_end_date;
  v_provider TEXT := COALESCE(NULLIF(BTRIM(p_payment_provider), ''), 'simulated_rpc_backend');
BEGIN
  -- Strict Check: Only allow users to fulfill for their own UUID.
  IF auth.uid() != p_user_id THEN
    RAISE EXCEPTION 'Unauthorized: Can only fulfill payments for your own account.';
  END IF;

  -- Idempotency guard: if webhook already recorded this Razorpay payment, skip duplicate insert
  IF v_provider LIKE 'razorpay_live_%' AND EXISTS (
    SELECT 1 FROM public.package_transactions WHERE payment_provider = v_provider
  ) THEN
    RETURN;
  END IF;

  -- Validate coupon
  IF p_coupon_code IS NOT NULL AND TRIM(p_coupon_code) != '' THEN
    SELECT * FROM public.validate_coupon(p_coupon_code, p_user_id, 'NEW', p_amount) INTO v_val;
    IF NOT v_val.is_valid THEN
      RAISE EXCEPTION 'Coupon validation failed: %', v_val.error_message;
    END IF;

    v_discount_amt := v_val.discount_amount;
    v_payable_amt := v_val.final_amount;

    IF v_val.discount_type = 'FREE_MONTHS' THEN
      v_final_end := p_package_end_date + (v_val.discount_value || ' months')::INTERVAL;
    END IF;
  END IF;

  -- 1. Fulfill Profile Package
  UPDATE public.profiles
  SET
    package_type = p_package_type,
    package_status = p_package_status,
    package_start_date = p_package_start_date,
    package_end_date = v_final_end,
    agent_credits = p_agent_credits
  WHERE id = p_user_id;

  v_txn_id := COALESCE(NULLIF(v_provider, 'simulated_rpc_backend'), 'TXN-MC-' || UPPER(SUBSTRING(md5(random()::text), 1, 9)));

  -- 2. Log Transaction with real Razorpay payment ID
  INSERT INTO public.package_transactions (
    user_id, package_type, amount, payment_provider
  ) VALUES (
    p_user_id, p_package_type, v_payable_amt, v_provider
  );

  -- 3. Record Coupon Usage
  IF p_coupon_code IS NOT NULL AND TRIM(p_coupon_code) != '' THEN
    UPDATE public.discount_master
    SET current_usage = current_usage + 1, updated_at = NOW()
    WHERE id = v_val.coupon_id;

    INSERT INTO public.user_discount_usage (
      user_id, coupon_id, customer_type, coupon_code, discount_applied,
      purchase_type, amount_before_discount, discount_amount, final_amount, transaction_id
    ) VALUES (
      p_user_id, v_val.coupon_id, v_val.customer_type, v_val.coupon_code, v_val.discount_value,
      'NEW', p_amount, v_discount_amt, v_payable_amt, v_txn_id
    );

    INSERT INTO public.discount_audit_log (action, coupon_code, performed_by, details)
    VALUES ('APPLY', v_val.coupon_code, p_user_id, jsonb_build_object('transaction_id', v_txn_id, 'purchase_type', 'NEW', 'amount', v_payable_amt));
  END IF;
END;
$$;

-- 3. Recreate get_platform_reports_v3 to also return topup_revenue
DROP FUNCTION IF EXISTS public.get_platform_reports_v3();

CREATE OR REPLACE FUNCTION public.get_platform_reports_v3()
RETURNS TABLE (
  report_date date,
  registered_count bigint,
  active_count bigint,
  talks_sold bigint,
  snehi_sold bigint,
  topup_revenue bigint,
  daily_revenue bigint,
  deleted_count bigint,
  total_messages bigint,
  total_voice_seconds bigint,
  custom_scenarios_created bigint
) AS $$
BEGIN
  RETURN QUERY
  WITH daily_stats AS (
    SELECT DATE(created_at AT TIME ZONE 'Asia/Kolkata') as dte FROM public.profiles
    UNION
    SELECT DATE(created_at AT TIME ZONE 'Asia/Kolkata') as dte FROM public.user_usage_events
    UNION
    SELECT DATE(original_created_at AT TIME ZONE 'Asia/Kolkata') as dte FROM public.deleted_users_archive
    UNION
    SELECT DATE(deleted_at AT TIME ZONE 'Asia/Kolkata') as dte FROM public.deleted_users_archive
    UNION
    SELECT DATE(created_at AT TIME ZONE 'Asia/Kolkata') as dte FROM public.package_transactions
    UNION
    SELECT DATE(created_at AT TIME ZONE 'Asia/Kolkata') as dte FROM public.topup_transactions
    UNION
    SELECT DATE(created_at AT TIME ZONE 'Asia/Kolkata') as dte FROM public.refunds
  ),
  unique_dates AS (
    SELECT DISTINCT dte FROM daily_stats WHERE dte IS NOT NULL
  )
  SELECT
    ud.dte as report_date,
    (
      COALESCE((SELECT COUNT(*) FROM public.profiles p WHERE DATE(p.created_at AT TIME ZONE 'Asia/Kolkata') = ud.dte), 0) +
      COALESCE((SELECT COUNT(*) FROM public.deleted_users_archive d WHERE DATE(d.original_created_at AT TIME ZONE 'Asia/Kolkata') = ud.dte), 0)
    )::bigint as registered_count,
    COALESCE((SELECT COUNT(DISTINCT up.user_id) FROM public.user_progress up WHERE DATE(up.updated_at AT TIME ZONE 'Asia/Kolkata') = ud.dte), 0)::bigint as active_count,
    COALESCE((SELECT COUNT(*) FROM public.package_transactions pt WHERE DATE(pt.created_at AT TIME ZONE 'Asia/Kolkata') = ud.dte AND pt.package_type IN ('TALKS', 'BOTH')), 0)::bigint as talks_sold,
    COALESCE((SELECT COUNT(*) FROM public.package_transactions pt WHERE DATE(pt.created_at AT TIME ZONE 'Asia/Kolkata') = ud.dte AND pt.package_type IN ('SNEHI', 'BOTH')), 0)::bigint as snehi_sold,
    COALESCE((SELECT SUM(amount) FROM public.topup_transactions tt WHERE DATE(tt.created_at AT TIME ZONE 'Asia/Kolkata') = ud.dte AND tt.status = 'SUCCESS'), 0)::bigint as topup_revenue,
    (
      COALESCE((SELECT SUM(amount) FROM public.package_transactions pt WHERE DATE(pt.created_at AT TIME ZONE 'Asia/Kolkata') = ud.dte), 0) +
      COALESCE((SELECT SUM(amount) FROM public.topup_transactions tt WHERE DATE(tt.created_at AT TIME ZONE 'Asia/Kolkata') = ud.dte AND tt.status = 'SUCCESS'), 0) -
      COALESCE((SELECT SUM(refund_amount) FROM public.refunds r WHERE DATE(r.created_at AT TIME ZONE 'Asia/Kolkata') = ud.dte AND r.status = 'completed'), 0)
    )::bigint as daily_revenue,
    COALESCE((SELECT COUNT(*) FROM public.deleted_users_archive d WHERE DATE(d.deleted_at AT TIME ZONE 'Asia/Kolkata') = ud.dte), 0)::bigint as deleted_count,
    COALESCE((SELECT COUNT(*) FROM public.user_usage_events uue WHERE DATE(uue.created_at AT TIME ZONE 'Asia/Kolkata') = ud.dte AND uue.event_type = 'TEXT_CHAT'), 0)::bigint as total_messages,
    COALESCE((SELECT SUM(amount) FROM public.user_usage_events uue WHERE DATE(uue.created_at AT TIME ZONE 'Asia/Kolkata') = ud.dte AND uue.event_type = 'VOICE_CHAT'), 0)::bigint as total_voice_seconds,
    COALESCE((SELECT COUNT(*) FROM public.lessons l WHERE DATE(l.created_at AT TIME ZONE 'Asia/Kolkata') = ud.dte AND l.scenario IS NOT NULL), 0)::bigint as custom_scenarios_created
  FROM unique_dates ud
  ORDER BY ud.dte DESC;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- -------------------------------------------------------------------------
-- ROLLBACK SQL
-- -------------------------------------------------------------------------
/*
DROP INDEX IF EXISTS public.idx_topup_transactions_razorpay_payment_id;
DROP INDEX IF EXISTS public.idx_package_transactions_payment_provider;
ALTER TABLE public.topup_transactions DROP COLUMN IF EXISTS razorpay_payment_id;
*/
