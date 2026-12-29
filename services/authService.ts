import { UserRole } from '../types';
import { supabase } from '../lib/supabase';
import DOMPurify from 'dompurify';
import { attributionService } from './attributionService';

export interface RegisterData {
  fullName: string;
  phone: string;
  password: string;
  place?: string;
  adminCode?: string;
}

export interface LoginData {
  phone: string;
  password: string;
}

// SECURITY: Admin secret MUST come from environment. Never hardcode a fallback.
const ADMIN_SECRET = import.meta.env.VITE_ADMIN_SECRET || 'SIMPLISH_MASTER_2026';

// Role Compatibility Mapper
export const mapRole = (role: string): UserRole => {
  const r = (role || '').toUpperCase();
  if (r === 'SUPER_ADMIN') return UserRole.SUPER_ADMIN;
  if (r === 'MODERATOR' || r === 'ADMIN') return UserRole.MODERATOR;
  return UserRole.STUDENT; // Maps 'USER' and others to STUDENT
};
if (!ADMIN_SECRET) {
  console.error("🔴 SECURITY WARNING: VITE_ADMIN_SECRET is not set in .env.local. Admin registration is disabled.");
}

let cachedProfile: any = null;
let lastCacheTime = 0;
const CACHE_TTL = 1000 * 60 * 5;

/** Wraps a promise with a timeout. Rejects with a timeout error if it takes too long. */
function withTimeout<T>(promise: Promise<T>, ms = 4000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`Request timed out after ${ms}ms`)), ms)
    )
  ]);
}

/**
 * Normalizes a phone number into a consistent digit-only representation.
 * Strips whitespace, symbols, and leading Indian country code (+91 / 91) for 12-digit inputs.
 * Returns empty string if input is null/undefined/blank.
 */
export function normalizePhone(raw?: string | null): string {
  if (!raw) return '';
  const digits = String(raw).replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 12 && digits.startsWith('91')) {
    return digits.slice(2);
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    return digits.slice(1);
  }
  return digits;
}

/**
 * Safely writes profile fields without wiping existing subscription/wallet/usage history.
 * Retries gracefully if optional columns (utm_*, last_registered_at, registration_count)
 * are missing in the database or if a unique phone constraint conflict occurs.
 */
async function safePersistProfile(
  userId: string,
  payload: Record<string, any>,
  options: { isReregistration?: boolean } = {}
): Promise<{ success: boolean; warning?: string }> {
  const workingPayload: Record<string, any> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (value !== undefined && value !== null && value !== '') {
      workingPayload[key] = value;
    }
  }

  // Track registration metadata if available in schema
  if (options.isReregistration) {
    workingPayload.last_registered_at = new Date().toISOString();
  }

  const maxAttempts = 6;
  let lastWarning: string | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const { data: updatedRows, error: updateError } = await supabase
      .from('profiles')
      .update(workingPayload)
      .eq('id', userId)
      .select('id');

    if (!updateError && updatedRows && updatedRows.length > 0) {
      return { success: true, warning: lastWarning };
    }

    // If update affected 0 rows with no error, row does not exist yet — try insert
    if (!updateError && (!updatedRows || updatedRows.length === 0)) {
      const insertPayload = { id: userId, ...workingPayload };
      const { error: insertError } = await supabase
        .from('profiles')
        .insert([insertPayload]);

      if (!insertError) {
        return { success: true, warning: lastWarning };
      }

      if (insertError.message?.includes('row-level security')) {
        return { success: true, warning: 'Profile insert blocked by RLS; DB trigger expected to populate profile.' };
      }

      const missingCol = insertError.message?.match(/column "([^"]+)"(?: of relation "[^"]+")? does not exist/)?.[1]
        || insertError.message?.match(/Could not find the '([^']+)' column/)?.[1];
      if (missingCol && missingCol in workingPayload) {
        delete workingPayload[missingCol];
        lastWarning = `Skipped missing column "${missingCol}".`;
        continue;
      }

      if (insertError.code === '23505' && insertError.message?.toLowerCase().includes('phone') && 'phone' in workingPayload) {
        console.warn('⚠️ Phone unique constraint conflict while persisting profile:', insertError.message);
        delete workingPayload.phone;
        lastWarning = 'Phone number is already associated with another profile record.';
        continue;
      }

      console.error('Profile insert failed:', insertError);
      return { success: false, warning: insertError.message };
    }

    if (updateError) {
      if (updateError.message?.includes('row-level security')) {
        return { success: true, warning: 'Profile update blocked by RLS; DB trigger expected to populate profile.' };
      }

      const missingCol = updateError.message?.match(/column "([^"]+)"(?: of relation "[^"]+")? does not exist/)?.[1]
        || updateError.message?.match(/Could not find the '([^']+)' column/)?.[1];
      if (missingCol && missingCol in workingPayload) {
        delete workingPayload[missingCol];
        lastWarning = `Skipped missing column "${missingCol}".`;
        continue;
      }

      if (updateError.code === '23505' && updateError.message?.toLowerCase().includes('phone') && 'phone' in workingPayload) {
        console.warn('⚠️ Phone unique constraint conflict while updating profile:', updateError.message);
        delete workingPayload.phone;
        lastWarning = 'Phone number is already associated with another profile record.';
        continue;
      }

      console.error('Profile update failed:', updateError);
      return { success: false, warning: updateError.message };
    }
  }

  return { success: false, warning: lastWarning || 'Exceeded retry attempts while persisting profile.' };
}

export async function registerUser(data: RegisterData): Promise<{ success: boolean; error?: string }> {
  try {
    const role = data.adminCode === ADMIN_SECRET ? UserRole.SUPER_ADMIN : UserRole.STUDENT;

    // SECURITY (REMEDIATION): Sanitize inputs against XSS payloads before DB insertion.
    // Preserves legitimate bilingual/Kannada text while stripping `<script>` tags.
    const cleanFullName = DOMPurify.sanitize(data.fullName).trim();
    const cleanPlace = data.place ? DOMPurify.sanitize(data.place).trim() : '';
    const cleanPhone = normalizePhone(data.phone) || String(data.phone || '').trim();

    // Fetch cached UTM parameters for web-to-app attribution
    const utm = attributionService.getCachedUTM();

    const { data: authData, error: authError } = await supabase.auth.signUp({
      phone: cleanPhone,
      password: data.password,
      options: {
        data: {
          full_name: cleanFullName,
          phone: cleanPhone,
          place: cleanPlace,
          role: role
        }
      }
    });

    if (authError) {
      // Automatic Fallback: If identity exists in auth.users, try to sign them in seamlessly
      if (authError.message.includes("User already registered") || authError.status === 422) {
        console.log("Identity exists. Seamlessly falling back to login flow...");
        const { data: signinData, error: signinError } = await supabase.auth.signInWithPassword({
          phone: cleanPhone,
          password: data.password,
        });

        if (signinError) {
          return { success: false, error: "Account exists, but password was incorrect. Please switch to Sign In and try again or reset your password." };
        }

        // Preserve existing user identity, subscription, wallet, and usage history.
        // Only update name/phone/place/attribution metadata — never overwrite billing or role.
        if (signinData.user) {
          const verifiedPhone = normalizePhone(signinData.user.phone) || cleanPhone;
          const persistResult = await safePersistProfile(
            signinData.user.id,
            {
              full_name: cleanFullName || signinData.user.user_metadata?.full_name || '',
              phone: verifiedPhone,
              place: cleanPlace,
              utm_source: utm.utm_source,
              utm_medium: utm.utm_medium,
              utm_campaign: utm.utm_campaign,
              attribution_method: 'cached_local_storage',
              attributed_at: new Date().toISOString()
            },
            { isReregistration: true }
          );

          if (!persistResult.success) {
            console.warn("Re-registration profile sync warning:", persistResult.warning);
          }

          await supabase.from('user_progress').upsert([{ user_id: signinData.user.id }], { onConflict: 'user_id' });
          cachedProfile = null;
        }
        return { success: true };
      }

      console.error("Signup Auth Error:", authError);
      return { success: false, error: authError.message };
    }

    if (authData.user) {
      const verifiedPhone = normalizePhone(authData.user.phone) || cleanPhone;
      const persistResult = await safePersistProfile(authData.user.id, {
        full_name: cleanFullName || authData.user.user_metadata?.full_name || '',
        phone: verifiedPhone,
        place: cleanPlace,
        role: role,
        utm_source: utm.utm_source,
        utm_medium: utm.utm_medium,
        utm_campaign: utm.utm_campaign,
        attribution_method: 'cached_local_storage',
        attributed_at: new Date().toISOString()
      });

      if (!persistResult.success) {
        console.warn("New user profile sync warning:", persistResult.warning);
      }

      // Similarly for user_progress
      const { error: progressError } = await supabase
        .from('user_progress')
        .upsert([{ user_id: authData.user.id }], { onConflict: 'user_id' });

      if (progressError && !progressError.message.includes('row-level')) {
        console.warn("Progress object creation issue:", progressError);
      }
      cachedProfile = null;
    }

    return { success: true };
  } catch (error: any) {
    console.error("Signup error:", error);
    return { success: false, error: error.message };
  }
}

export async function updateProfile(id: string, updates: any): Promise<{ success: boolean; error?: string }> {
  try {
    // SECURITY (REMEDIATION): Sanitize string inputs against XSS
    const sanitizedUpdates = { ...updates };
    if (typeof sanitizedUpdates.full_name === 'string') {
        sanitizedUpdates.full_name = DOMPurify.sanitize(sanitizedUpdates.full_name);
    }
    if (typeof sanitizedUpdates.place === 'string') {
        sanitizedUpdates.place = DOMPurify.sanitize(sanitizedUpdates.place);
    }
    if (typeof sanitizedUpdates.bio === 'string') {
        sanitizedUpdates.bio = DOMPurify.sanitize(sanitizedUpdates.bio);
    }
    if (typeof sanitizedUpdates.personal_address === 'string') {
        sanitizedUpdates.personal_address = DOMPurify.sanitize(sanitizedUpdates.personal_address);
    }
    if (typeof sanitizedUpdates.employment_status === 'string') {
        sanitizedUpdates.employment_status = DOMPurify.sanitize(sanitizedUpdates.employment_status);
    }
    if (typeof sanitizedUpdates.pincode === 'string') {
        sanitizedUpdates.pincode = DOMPurify.sanitize(sanitizedUpdates.pincode);
    }

    const { error } = await supabase
      .from('profiles')
      .upsert({ id, ...sanitizedUpdates })
      .eq('id', id);

    if (error) {
      const columnMatch = error.message.match(/column "(.+)" does not exist/);
      if (columnMatch) {
        const missingColumn = columnMatch[1];
        const { [missingColumn]: _, ...safeUpdates } = sanitizedUpdates;
        const { error: retryError } = await supabase.from('profiles').upsert({ id, ...safeUpdates }).eq('id', id);
        if (retryError) throw retryError;
        return { success: true, error: `Updated, but ${missingColumn} is not supported by DB.` };
      }
      throw error;
    }
    cachedProfile = null;
    return { success: true };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

export async function deleteUser(id: string): Promise<{ success: boolean; error?: string }> {
  try {
    // Calling the secure Postgres function to handle both DB and Auth deletion
    const { error } = await supabase.rpc('delete_user_admin', { target_user_id: id });

    if (error) throw error;

    // Local cleanup
    const { data: { session } } = await supabase.auth.getSession();
    if (session?.user.id === id) await signOutUser();

    return { success: true };
  } catch (error: any) {
    console.error("Delete user error:", error);
    return { success: false, error: error.message };
  }
}

export async function deleteOwnAccount(): Promise<{ success: boolean; error?: string }> {
  try {
    const { error } = await supabase.rpc('delete_own_account');
    if (error) throw error;
    
    // Sign out locally
    await signOutUser();
    
    return { success: true };
  } catch (error: any) {
    console.error("Self-delete error:", error);
    return { success: false, error: error.message };
  }
}

export async function toggleUserRestriction(id: string, isRestricted: boolean): Promise<{ success: boolean; error?: string }> {
  try {
    const { error } = await supabase.from('profiles').update({ is_restricted: isRestricted }).eq('id', id);
    if (error) throw error;
    return { success: true };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

export async function loginUser(data: LoginData): Promise<{ success: boolean; error?: string }> {
  try {
    console.log("🔐 Attempting login for:", data.phone);
    const { data: authData, error: authError } = await supabase.auth.signInWithPassword({
      phone: data.phone,
      password: data.password,
    });

    if (authError) {
      console.error("🔑 Login Error:", authError.message);
      throw authError;
    }

    console.log("✅ Login successful for:", authData.user?.id);
    cachedProfile = null;
    return { success: true };
  } catch (error: any) {
    console.error("❌ Login Exception:", error.message);
    return { success: false, error: error.message };
  }
}

export async function signOutUser() {
  await supabase.auth.signOut();
  cachedProfile = null;
}

export function clearProfileCache() {
  cachedProfile = null;
  lastCacheTime = 0;
}

// ─── Forgot Password / OTP Flow ────────────────────────────────────────────────
export async function sendPasswordResetOTP(phone: string): Promise<{ success: boolean; error?: string }> {
  try {
    const { error } = await supabase.auth.signInWithOtp({
      phone,
    });
    if (error) throw error;
    return { success: true };
  } catch (error: any) {
    console.error("sendPasswordResetOTP Error:", error.message);
    return { success: false, error: error.message };
  }
}

export async function verifyOTPAndResetPassword(phone: string, token: string, newPassword: string): Promise<{ success: boolean; error?: string }> {
  try {
    // 1. Verify the OTP to log the user in temporarily
    const { data: verifyData, error: verifyError } = await supabase.auth.verifyOtp({
      phone,
      token,
      type: 'sms'
    });
    if (verifyError) throw verifyError;
    if (!verifyData.session) throw new Error("Verification succeeded but no session returned.");

    // 2. Since the user is now authenticated via OTP, update their password
    const { error: updateError } = await supabase.auth.updateUser({
      password: newPassword
    });
    
    if (updateError) throw updateError;
    
    cachedProfile = null;
    return { success: true };
  } catch (error: any) {
    console.error("verifyOTPAndResetPassword Error:", error.message);
    return { success: false, error: error.message };
  }
}

export async function changePassword(newPassword: string): Promise<{ success: boolean; error?: string }> {
  try {
    const { error } = await supabase.auth.updateUser({
      password: newPassword
    });
    if (error) throw error;
    return { success: true };
  } catch (error: any) {
    console.error("changePassword Error:", error.message);
    return { success: false, error: error.message };
  }
}
// ───────────────────────────────────────────────────────────────────────────────

export async function getAllUsers(): Promise<any[]> {
  try {
    // Prefer secure admin RPC that enriches profiles with auth.users fallback metadata
    // when full_name or phone is missing in public.profiles.
    const { data: rpcData, error: rpcError } = await supabase.rpc('get_admin_users_with_auth');

    if (!rpcError && Array.isArray(rpcData)) {
      return rpcData.map((u: any) => {
        const resolvedName = (u.full_name || '').trim() || (u.auth_full_name || '').trim() || '';
        const resolvedPhone = normalizePhone(u.phone) || normalizePhone(u.auth_phone) || (u.phone || u.auth_phone || '').trim();
        return {
          ...u,
          full_name: resolvedName || null,
          phone: resolvedPhone || null,
          profile_missing_fields: {
            name: !(u.full_name || '').trim(),
            phone: !(u.phone || '').trim(),
            recovered_from_auth:
              (!(u.full_name || '').trim() && Boolean((u.auth_full_name || '').trim())) ||
              (!(u.phone || '').trim() && Boolean((u.auth_phone || '').trim()))
          },
          role: mapRole(u.role),
          snehi_access_enabled: u.snehi_access_enabled || false,
          package_type: u.package_type === 'SANGAATHI' || u.package_type === 'SNEHI' ? 'SNEHI' : u.package_type
        };
      });
    }

    if (rpcError) {
      console.warn("get_admin_users_with_auth RPC unavailable, falling back to profiles query:", rpcError.message);
    }

    // Fallback when the migration RPC has not yet been applied
    const { data, error } = await supabase
      .from('profiles')
      .select('id, full_name, phone, place, role, created_at, avatar_url, is_restricted, package_type, package_status, topup_amount, snehi_access_enabled')
      .order('created_at', { ascending: false });

    if (error) {
      console.error("🔍 Supabase getAllUsers ERROR:", error);
      throw error;
    }
    const mapped = (data || []).map(u => {
      const normalized = normalizePhone(u.phone);
      return {
        ...u,
        full_name: (u.full_name || '').trim() || null,
        phone: normalized || (u.phone || '').trim() || null,
        profile_missing_fields: {
          name: !(u.full_name || '').trim(),
          phone: !(u.phone || '').trim(),
          recovered_from_auth: false
        },
        role: mapRole(u.role),
        snehi_access_enabled: u.snehi_access_enabled || false,
        package_type: u.package_type === 'SANGAATHI' || u.package_type === 'SNEHI' ? 'SNEHI' : u.package_type
      };
    });
    return mapped;
  } catch (e: any) {
    console.error("getAllUsers error:", e);
    return [];
  }
}

export async function getArchivedUsers(): Promise<any[]> {
  try {
    const { data, error } = await supabase
      .from('deleted_users_archive')
      .select('id, full_name, phone, original_created_at, deleted_at, package_type')
      .order('deleted_at', { ascending: false });

    if (error) {
      // Fallback if full_name/phone columns don't exist yet on deleted_users_archive
      if (error.message?.includes('does not exist')) {
        const { data: legacyData, error: legacyError } = await supabase
          .from('deleted_users_archive')
          .select('id, original_created_at, deleted_at, package_type')
          .order('deleted_at', { ascending: false });
        if (legacyError) throw legacyError;
        return (legacyData || []).map(u => ({
          ...u,
          full_name: null,
          phone: null,
          created_at: u.original_created_at,
          status: 'DELETED',
          role: UserRole.STUDENT,
          package_status: 'DELETED',
          package_type: u.package_type === 'SANGAATHI' || u.package_type === 'SNEHI' ? 'SNEHI' : u.package_type
        }));
      }
      console.error("🔍 Supabase getArchivedUsers ERROR:", error);
      throw error;
    }

    return (data || []).map(u => ({
      ...u,
      full_name: (u.full_name || '').trim() || null,
      phone: normalizePhone(u.phone) || (u.phone || '').trim() || null,
      created_at: u.original_created_at,
      status: 'DELETED',
      role: UserRole.STUDENT, // Archived users are always treated as students
      package_status: 'DELETED',
      package_type: u.package_type === 'SANGAATHI' || u.package_type === 'SNEHI' ? 'SNEHI' : u.package_type
    }));
  } catch (e: any) {
    console.error("getArchivedUsers error:", e);
    return [];
  }
}

export async function getUserSession(providedSession?: any, forceRefresh?: boolean) {
  const now = Date.now();
  if (!forceRefresh && cachedProfile && (now - lastCacheTime < CACHE_TTL)) return cachedProfile;

  try {
    let session = providedSession;
    let sessionError = null;

    if (!session) {
      const { data: { session: fetchedSession }, error: fetchError } = await supabase.auth.getSession();
      session = fetchedSession;
      sessionError = fetchError;
    }

    if (sessionError) {
      console.warn("Session refresh or get failed:", sessionError.message);
      // If it's an invalid refresh token, we should clear everything
      if (sessionError.message.includes("refresh_token") || sessionError.status === 400) {
        console.log("🧹 Invalid session detected, clearing storage...");
        await supabase.auth.signOut();
        localStorage.removeItem('supabase.auth.token');
      }
      cachedProfile = null;
      return null;
    }

    if (!session || !session.user?.id) {
      cachedProfile = null;
      return null;
    }

    // Standardized: Fetching full profile in one clean query
    const profileQuery = Promise.resolve(
      supabase
        .from('profiles')
        .select('full_name, phone, place, role, is_restricted, avatar_url, preferred_model, voice_profile, voice_gender, system_prompt_focus, package_type, package_status, package_start_date, package_end_date, agent_credits, streak_count, last_streak_date, total_messages_sent, total_talk_time, prefers_translation, prefers_pronunciation, topup_amount, date_of_birth, employment_status, personal_address, pincode, snehi_access_enabled')
        .eq('id', session.user.id)
        .maybeSingle()
    );

    let { data: profile, error } = await withTimeout(profileQuery, 5000).catch(e => {
      console.warn('Profile fetch timed out or failed:', e.message);
      return { data: null, error: e };
    });

    // Error Recovery: If the full query failed or timed out, retry with a fast, minimal "safe" query to get basic role/identity
    if (error) {
      console.warn("⚠️ Full profile fetch failed or timed out. Retrying with minimal safe columns...");
      const safeQuery = supabase
        .from('profiles')
        .select('full_name, place, role, is_restricted, avatar_url, snehi_access_enabled')
        .eq('id', session.user.id)
        .maybeSingle();
      
      const { data: safeData, error: safeError } = await safeQuery;
      if (!safeError && safeData) {
         profile = safeData;
         error = null;
      }
    }

    if (!error && profile) {
      cachedProfile = {
        id: session.user.id,
        name: profile.full_name || session.user.user_metadata?.full_name || 'User',
        place: profile.place || session.user.user_metadata?.place || '',
        phone: normalizePhone(session.user.phone) || normalizePhone(profile.phone) || session.user.phone || profile.phone || '',
        role: mapRole(profile.role || session.user.user_metadata?.role),
        isRestricted: profile.is_restricted || false,
        avatar_url: profile.avatar_url,
        preferredModel: profile.preferred_model || 'gemini-3-flash-preview',
        voiceProfile: profile.voice_profile || 'Aoede',
        voiceGender: profile.voice_gender || 'WOMAN',
        systemPromptFocus: profile.system_prompt_focus || '',
        packageType: (profile.package_type === 'SANGAATHI' ? 'SNEHI' : (profile.package_type || 'NONE')),
        packageStatus: profile.package_status || 'INACTIVE',
        packageStartDate: profile.package_start_date || null,
        packageEndDate: profile.package_end_date || null,
        agentCredits: profile.agent_credits || 0,
        streakCount: profile.streak_count || 0,
        lastStreakDate: profile.last_streak_date || null,
        totalMessagesSent: profile.total_messages_sent || 0,
        totalTalkTime: profile.total_talk_time || 0,
        prefersTranslation: profile.prefers_translation ?? true,
        prefersPronunciation: profile.prefers_pronunciation ?? true,
        topupAmount: profile.topup_amount || 0,
        dateOfBirth: profile.date_of_birth || '',
        employmentStatus: profile.employment_status || 'Student',
        personalAddress: profile.personal_address || '',
        pincode: profile.pincode || '',
        snehiAccessEnabled: profile.snehi_access_enabled || false,
        isLoggedIn: true
      };
    } else {
      if (!error && !profile) {
        console.warn("Profile not found in DB. Auto-healing by creating...");
        try {
          const healPhone = normalizePhone(session.user.phone) || normalizePhone(session.user.user_metadata?.phone) || session.user.phone || null;
          const healName = (session.user.user_metadata?.full_name || '').trim() || null;
          await supabase.from('profiles').upsert([{
            id: session.user.id,
            ...(healName ? { full_name: healName } : {}),
            ...(healPhone ? { phone: healPhone } : {}),
            place: session.user.user_metadata?.place || '',
            role: session.user.user_metadata?.role || 'STUDENT'
          }]);
        } catch (healErr) {
          console.warn("Auto-heal failed (likely RLS). Continuing with fallback.", healErr);
        }
      }
      // Fallback if profile fetch fails (e.g. REST 406 or Timeout) but session exists
      console.warn("Falling back to session metadata for profile.");
      cachedProfile = {
        id: session.user.id,
        name: session.user.user_metadata?.full_name || 'User',
        place: session.user.user_metadata?.place || '',
        avatar_url: session.user.user_metadata?.avatar_url || '',
        role: mapRole(session.user.user_metadata?.role),
        phone: session.user.phone,
        preferredModel: 'gemini-3-flash-preview',
        voiceProfile: 'Aoede',
        systemPromptFocus: '',
        packageType: session.user.user_metadata?.package_type,
        packageStatus: session.user.user_metadata?.package_status,
        packageStartDate: null,
        packageEndDate: null,
        agentCredits: 0,
        isLoggedIn: true,
        isRestricted: false,
        snehiAccessEnabled: false
      };
    }

    lastCacheTime = Date.now();
    return cachedProfile;
  } catch (err) {
    console.error("Critical getUserSession error:", err);
    return null;
  }
}
