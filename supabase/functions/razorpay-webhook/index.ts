import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

/**
 * Supabase Edge Function: razorpay-webhook
 * Verifies Razorpay HMAC-SHA256 webhook signatures and idempotently fulfills
 * captured package & top-up payments even if the client tab closes or drops offline.
 *
 * Required Supabase Secrets:
 *   - RAZORPAY_WEBHOOK_SECRET
 *   - SUPABASE_URL (auto-provided in Supabase Edge runtime)
 *   - SUPABASE_SERVICE_ROLE_KEY (auto-provided in Supabase Edge runtime)
 */

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type, x-razorpay-signature',
}

function normalizePhone(raw?: string | null): string {
  if (!raw) return ''
  const digits = String(raw).replace(/\D/g, '')
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2)
  if (digits.length === 11 && digits.startsWith('0')) return digits.slice(1)
  return digits
}

async function verifySignature(rawBody: string, signature: string, secret: string): Promise<boolean> {
  if (!signature || !secret) return false
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(rawBody))
  const expected = Array.from(new Uint8Array(mac))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')

  if (expected.length !== signature.length) return false
  let diff = 0
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i)
  }
  return diff === 0
}

function resolveUpgradedPackage(currentType: string | null | undefined, purchasedType: string): string {
  const cur = (currentType || 'NONE').toUpperCase()
  const pur = (purchasedType || 'TALKS').toUpperCase()
  if (cur === 'BOTH' || pur === 'BOTH') return 'BOTH'
  if (cur === 'TALKS' && pur === 'SNEHI') return 'BOTH'
  if (cur === 'SNEHI' && pur === 'TALKS') return 'BOTH'
  return pur
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  try {
    const webhookSecret = Deno.env.get('RAZORPAY_WEBHOOK_SECRET') ?? ''
    const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? ''
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''

    if (!webhookSecret || !supabaseUrl || !serviceRoleKey) {
      console.error('[razorpay-webhook] Missing required secrets.')
      return new Response(JSON.stringify({ error: 'Webhook secrets not configured' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    const rawBody = await req.text()
    const signature = req.headers.get('x-razorpay-signature') ?? ''

    const valid = await verifySignature(rawBody, signature, webhookSecret)
    if (!valid) {
      console.warn('[razorpay-webhook] Invalid signature rejected.')
      return new Response(JSON.stringify({ error: 'Invalid signature' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    const event = JSON.parse(rawBody)
    if (event.event !== 'payment.captured') {
      return new Response(JSON.stringify({ ok: true, ignored: event.event }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    const payment = event?.payload?.payment?.entity
    if (!payment?.id) {
      return new Response(JSON.stringify({ error: 'Missing payment entity' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    const paymentId: string = payment.id
    const amountRupees = Math.round(Number(payment.amount || 0) / 100)
    const providerRef = `razorpay_live_${paymentId}`
    const notes = payment.notes || {}
    const purchaseType = String(notes.purchase_type || 'PACKAGE').toUpperCase()
    const capturedAt = payment.created_at
      ? new Date(Number(payment.created_at) * 1000).toISOString()
      : new Date().toISOString()

    const supabase = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false },
    })

    // 1. Resolve user_id via notes.user_id or normalized contact phone
    let profile: any = null
    if (notes.user_id) {
      const { data } = await supabase
        .from('profiles')
        .select('id, package_type, package_end_date, agent_credits, topup_amount')
        .eq('id', notes.user_id)
        .maybeSingle()
      profile = data
    }

    if (!profile) {
      const normPhone = normalizePhone(notes.phone || payment.contact)
      if (normPhone) {
        const { data } = await supabase
          .from('profiles')
          .select('id, package_type, package_end_date, agent_credits, topup_amount')
          .eq('phone', normPhone)
          .maybeSingle()
        profile = data
      }
    }

    if (!profile) {
      console.error(`[razorpay-webhook] User not found for payment ${paymentId}`)
      return new Response(JSON.stringify({ ok: false, error: 'User not found', payment_id: paymentId }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    // 2. Idempotent fulfillment
    if (purchaseType === 'TOPUP') {
      const { data: existingTopup } = await supabase
        .from('topup_transactions')
        .select('id')
        .eq('user_id', profile.id)
        .eq('razorpay_payment_id', paymentId)
        .maybeSingle()

      if (existingTopup) {
        return new Response(JSON.stringify({ ok: true, already_processed: true, payment_id: paymentId }), {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }

      const minutes = Number(notes.minutes || (amountRupees >= 299 ? 160 : amountRupees >= 199 ? 105 : 50))
      const baseDate = profile.package_end_date && new Date(profile.package_end_date) > new Date()
        ? new Date(profile.package_end_date)
        : new Date()
      const newEnd = new Date(baseDate.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString()

      await supabase.from('profiles').update({
        agent_credits: Number(profile.agent_credits || 0) + minutes,
        topup_amount: Number(profile.topup_amount || 0) + amountRupees,
        package_end_date: newEnd,
      }).eq('id', profile.id)

      await supabase.from('topup_transactions').insert([{
        user_id: profile.id,
        amount: amountRupees,
        minutes,
        status: 'SUCCESS',
        razorpay_payment_id: paymentId,
        created_at: capturedAt,
      }])

      console.log(`[razorpay-webhook] Fulfilled TOPUP ${paymentId} for ${profile.id} (₹${amountRupees}, ${minutes}m)`)
      return new Response(JSON.stringify({ ok: true, type: 'TOPUP', payment_id: paymentId }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    // PACKAGE fulfillment (default: TALKS)
    const { data: existingPkg } = await supabase
      .from('package_transactions')
      .select('id')
      .eq('payment_provider', providerRef)
      .maybeSingle()

    if (existingPkg) {
      return new Response(JSON.stringify({ ok: true, already_processed: true, payment_id: paymentId }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    const purchasedType = String(notes.package_type || 'TALKS').toUpperCase()
    const newPackageType = resolveUpgradedPackage(profile.package_type, purchasedType)
    const baseDate = profile.package_end_date && new Date(profile.package_end_date) > new Date()
      ? new Date(profile.package_end_date)
      : new Date(capturedAt)
    const newEnd = new Date(baseDate.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString()

    await supabase.from('profiles').update({
      package_type: newPackageType,
      package_status: 'ACTIVE',
      package_start_date: capturedAt,
      package_end_date: newEnd,
    }).eq('id', profile.id)

    await supabase.from('package_transactions').insert([{
      user_id: profile.id,
      package_type: purchasedType,
      amount: amountRupees,
      payment_provider: providerRef,
      created_at: capturedAt,
    }])

    console.log(`[razorpay-webhook] Fulfilled PACKAGE ${purchasedType} (${paymentId}) for ${profile.id} (₹${amountRupees})`)
    return new Response(JSON.stringify({ ok: true, type: 'PACKAGE', package_type: purchasedType, payment_id: paymentId }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  } catch (err: any) {
    console.error('[razorpay-webhook] Error:', err)
    return new Response(JSON.stringify({ error: err?.message || 'Internal server error' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})
