-- =========================================================================
-- MIGRATION: Fix Re-Registration Profile Integrity & Admin User Listing
-- Date: 2026-12-29
-- IMPORTANT: DO NOT RUN AUTOMATICALLY ON PRODUCTION WITHOUT APPROVAL.
--            Always take a backup / snapshot before running migrations.
-- =========================================================================

-- -------------------------------------------------------------------------
-- 1. DIAGNOSTIC QUERY (READ-ONLY — RUN FIRST TO INSPECT AFFECTED RECORDS)
-- -------------------------------------------------------------------------
-- Compare public.profiles against auth.users to identify rows where
-- full_name or phone is missing in profiles but exists in auth.users.
/*
SELECT
  p.id,
  p.full_name        AS profile_full_name,
  u.raw_user_meta_data->>'full_name' AS auth_full_name,
  p.phone            AS profile_phone,
  u.phone            AS auth_phone,
  p.role,
  p.package_type,
  p.package_status,
  p.topup_amount,
  p.created_at       AS profile_created_at,
  u.created_at       AS auth_created_at,
  u.last_sign_in_at
FROM public.profiles p
LEFT JOIN auth.users u ON u.id = p.id
WHERE NULLIF(BTRIM(COALESCE(p.full_name, '')), '') IS NULL
   OR NULLIF(BTRIM(COALESCE(p.phone, '')), '') IS NULL
ORDER BY p.created_at DESC;
*/

-- -------------------------------------------------------------------------
-- 2. BACKUP TABLE (RECOMMENDED BEFORE RUNNING BACKFILL UPDATE)
-- -------------------------------------------------------------------------
/*
CREATE TABLE IF NOT EXISTS public.profiles_backup_20261229 AS
SELECT * FROM public.profiles;
*/

-- -------------------------------------------------------------------------
-- 3. ADD REGISTRATION TRACKING COLUMNS TO public.profiles (NON-DESTRUCTIVE)
-- -------------------------------------------------------------------------
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS last_registered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS registration_count INTEGER NOT NULL DEFAULT 1;

-- Backfill last_registered_at only where NULL (preserves existing timestamps)
UPDATE public.profiles
SET last_registered_at = created_at
WHERE last_registered_at IS NULL AND created_at IS NOT NULL;

-- -------------------------------------------------------------------------
-- 4. ENSURE deleted_users_archive HAS IDENTITY COLUMNS FOR ACCOUNT HISTORY
-- -------------------------------------------------------------------------
ALTER TABLE public.deleted_users_archive
  ADD COLUMN IF NOT EXISTS full_name TEXT,
  ADD COLUMN IF NOT EXISTS phone TEXT;

-- Update archive_user_data to preserve name & phone for historical audit
CREATE OR REPLACE FUNCTION public.archive_user_data(target_user_id uuid)
RETURNS void AS $$
DECLARE
  v_full_name text;
  v_phone text;
  v_created_at timestamp with time zone;
  v_package_type text;
  v_voice_secs bigint;
  v_msgs bigint;
BEGIN
  SELECT
    full_name,
    phone,
    created_at,
    package_type,
    COALESCE(total_talk_time, 0),
    COALESCE(total_messages_sent, 0)
  INTO v_full_name, v_phone, v_created_at, v_package_type, v_voice_secs, v_msgs
  FROM public.profiles
  WHERE id = target_user_id;

  IF FOUND THEN
    INSERT INTO public.deleted_users_archive (
      id, full_name, phone, original_created_at, package_type, total_voice_seconds, total_messages
    )
    VALUES (
      target_user_id, v_full_name, v_phone, v_created_at, COALESCE(v_package_type, 'NONE'), v_voice_secs, v_msgs
    )
    ON CONFLICT (id) DO UPDATE SET
      full_name = COALESCE(EXCLUDED.full_name, public.deleted_users_archive.full_name),
      phone = COALESCE(EXCLUDED.phone, public.deleted_users_archive.phone),
      original_created_at = EXCLUDED.original_created_at,
      package_type = EXCLUDED.package_type,
      total_voice_seconds = EXCLUDED.total_voice_seconds,
      total_messages = EXCLUDED.total_messages;
  END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, auth;

-- -------------------------------------------------------------------------
-- 5. SAFE AUTH -> PROFILE SYNC TRIGGER (ONLY FILLS MISSING VALUES)
-- -------------------------------------------------------------------------
-- Ensures newly created auth.users rows always have a profile record with
-- full_name and phone populated from auth metadata / verified phone.
-- Never overwrites existing non-empty values or billing/usage history.
CREATE OR REPLACE FUNCTION public.handle_new_auth_user()
RETURNS TRIGGER AS $$
DECLARE
  v_raw_phone text;
  v_norm_phone text;
  v_full_name text;
  v_place text;
  v_role text;
BEGIN
  v_raw_phone := NULLIF(BTRIM(COALESCE(NEW.phone, NEW.raw_user_meta_data->>'phone', '')), '');
  v_norm_phone := regexp_replace(COALESCE(v_raw_phone, ''), '\D', '', 'g');
  IF length(v_norm_phone) = 12 AND left(v_norm_phone, 2) = '91' THEN
    v_norm_phone := substr(v_norm_phone, 3);
  ELSIF length(v_norm_phone) = 11 AND left(v_norm_phone, 1) = '0' THEN
    v_norm_phone := substr(v_norm_phone, 2);
  END IF;
  IF v_norm_phone = '' THEN
    v_norm_phone := NULL;
  END IF;

  v_full_name := NULLIF(BTRIM(COALESCE(NEW.raw_user_meta_data->>'full_name', '')), '');
  v_place := NULLIF(BTRIM(COALESCE(NEW.raw_user_meta_data->>'place', '')), '');
  v_role := COALESCE(NULLIF(BTRIM(COALESCE(NEW.raw_user_meta_data->>'role', '')), ''), 'STUDENT');

  INSERT INTO public.profiles (id, full_name, phone, place, role, last_registered_at, registration_count)
  VALUES (NEW.id, v_full_name, v_norm_phone, v_place, v_role, NOW(), 1)
  ON CONFLICT (id) DO UPDATE SET
    full_name = COALESCE(NULLIF(BTRIM(public.profiles.full_name), ''), EXCLUDED.full_name),
    phone = COALESCE(NULLIF(BTRIM(public.profiles.phone), ''), EXCLUDED.phone),
    place = COALESCE(NULLIF(BTRIM(public.profiles.place), ''), EXCLUDED.place),
    last_registered_at = COALESCE(public.profiles.last_registered_at, EXCLUDED.last_registered_at);

  RETURN NEW;
EXCEPTION
  WHEN unique_violation THEN
    -- If phone already exists on another profile row, create/keep profile without failing auth signup
    INSERT INTO public.profiles (id, full_name, place, role, last_registered_at, registration_count)
    VALUES (NEW.id, v_full_name, v_place, v_role, NOW(), 1)
    ON CONFLICT (id) DO UPDATE SET
      full_name = COALESCE(NULLIF(BTRIM(public.profiles.full_name), ''), EXCLUDED.full_name),
      place = COALESCE(NULLIF(BTRIM(public.profiles.place), ''), EXCLUDED.place),
      last_registered_at = COALESCE(public.profiles.last_registered_at, EXCLUDED.last_registered_at);
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, auth;

DROP TRIGGER IF EXISTS on_auth_user_created_sync_profile ON auth.users;
CREATE TRIGGER on_auth_user_created_sync_profile
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_auth_user();

-- -------------------------------------------------------------------------
-- 6. ADMIN RPC: ENRICH USER LIST WITH AUTH METADATA FALLBACK
-- -------------------------------------------------------------------------
-- Returns all profiles enriched with auth.users.phone and
-- auth.users.raw_user_meta_data->>'full_name' so the Admin Dashboard never
-- shows "Number Unavailable" or "Name Unavailable" if auth.users has the data.
CREATE OR REPLACE FUNCTION public.get_admin_users_with_auth()
RETURNS TABLE (
  id uuid,
  full_name text,
  auth_full_name text,
  phone text,
  auth_phone text,
  place text,
  role text,
  created_at timestamptz,
  last_registered_at timestamptz,
  registration_count integer,
  avatar_url text,
  is_restricted boolean,
  package_type text,
  package_status text,
  topup_amount numeric,
  snehi_access_enabled boolean
) AS $$
BEGIN
  -- Strict Admin/Moderator authorization check
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE profiles.id = auth.uid()
      AND profiles.role IN ('ADMIN', 'SUPER_ADMIN', 'MODERATOR')
  ) THEN
    RAISE EXCEPTION 'Unauthorized: Only administrators can list users.';
  END IF;

  RETURN QUERY
  SELECT
    p.id,
    p.full_name,
    NULLIF(BTRIM(COALESCE(u.raw_user_meta_data->>'full_name', '')), '') AS auth_full_name,
    p.phone,
    NULLIF(BTRIM(COALESCE(u.phone, u.raw_user_meta_data->>'phone', '')), '') AS auth_phone,
    p.place,
    p.role,
    p.created_at,
    COALESCE(p.last_registered_at, p.created_at) AS last_registered_at,
    COALESCE(p.registration_count, 1) AS registration_count,
    p.avatar_url,
    p.is_restricted,
    p.package_type,
    p.package_status,
    COALESCE(p.topup_amount, 0)::numeric AS topup_amount,
    COALESCE(p.snehi_access_enabled, FALSE) AS snehi_access_enabled
  FROM public.profiles p
  LEFT JOIN auth.users u ON u.id = p.id
  ORDER BY p.created_at DESC;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, auth;

GRANT EXECUTE ON FUNCTION public.get_admin_users_with_auth() TO authenticated;

-- -------------------------------------------------------------------------
-- 7. OPTIONAL BACKFILL (UNCOMMENT ONLY AFTER REVIEWING DIAGNOSTIC QUERY)
-- -------------------------------------------------------------------------
-- Safely populates NULL/empty full_name and phone on existing profiles from
-- auth.users without modifying billing, subscriptions, wallet, or usage.
/*
UPDATE public.profiles p
SET
  full_name = COALESCE(
    NULLIF(BTRIM(p.full_name), ''),
    NULLIF(BTRIM(u.raw_user_meta_data->>'full_name'), '')
  ),
  phone = COALESCE(
    NULLIF(BTRIM(p.phone), ''),
    CASE
      WHEN length(regexp_replace(COALESCE(u.phone, ''), '\D', '', 'g')) = 12
           AND left(regexp_replace(COALESCE(u.phone, ''), '\D', '', 'g'), 2) = '91'
      THEN substr(regexp_replace(COALESCE(u.phone, ''), '\D', '', 'g'), 3)
      ELSE NULLIF(regexp_replace(COALESCE(u.phone, ''), '\D', '', 'g'), '')
    END
  )
FROM auth.users u
WHERE u.id = p.id
  AND (
    NULLIF(BTRIM(COALESCE(p.full_name, '')), '') IS NULL
    OR NULLIF(BTRIM(COALESCE(p.phone, '')), '') IS NULL
  )
  AND NOT EXISTS (
    -- Skip phone backfill if another profile already holds that normalized phone
    SELECT 1 FROM public.profiles other
    WHERE other.id <> p.id
      AND NULLIF(BTRIM(COALESCE(p.phone, '')), '') IS NULL
      AND other.phone = CASE
        WHEN length(regexp_replace(COALESCE(u.phone, ''), '\D', '', 'g')) = 12
             AND left(regexp_replace(COALESCE(u.phone, ''), '\D', '', 'g'), 2) = '91'
        THEN substr(regexp_replace(COALESCE(u.phone, ''), '\D', '', 'g'), 3)
        ELSE NULLIF(regexp_replace(COALESCE(u.phone, ''), '\D', '', 'g'), '')
      END
  );
*/

-- -------------------------------------------------------------------------
-- 8. ROLLBACK SQL (EXECUTE ONLY IF REVERTING THIS MIGRATION)
-- -------------------------------------------------------------------------
/*
DROP TRIGGER IF EXISTS on_auth_user_created_sync_profile ON auth.users;
DROP FUNCTION IF EXISTS public.handle_new_auth_user();
DROP FUNCTION IF EXISTS public.get_admin_users_with_auth();

ALTER TABLE public.profiles
  DROP COLUMN IF EXISTS last_registered_at,
  DROP COLUMN IF EXISTS registration_count;

-- Only restore backed-up rows if backfill was executed and needs reversal:
-- UPDATE public.profiles p
-- SET full_name = b.full_name, phone = b.phone
-- FROM public.profiles_backup_20261229 b
-- WHERE p.id = b.id;
*/
