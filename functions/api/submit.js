/**
 * Cloudflare Pages Function: /api/submit
 * Server-side proxy for KickStart Functional Primary Care forms.
 * Keeps Make.com webhook URLs hidden from scrapers, enforces Turnstile + field validation,
 * runs Gemini AI B2B spam classification with 7-day KV quarantine + 1-click approval,
 * and forwards valid multipart/form-data payloads (including insurance card files) to Make.
 */

async function signId(id, secret) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(id));
  return Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function classifyLead(firstName, lastName, email, details, apiKey) {
  const cleanDetails = (details || '').trim();
  if (!cleanDetails || !apiKey) {
    return { verdict: 'REAL_LEAD', reason: 'No message details to flag' };
  }

  const prompt = [
    'Classify this website functional primary care clinic inquiry as REAL_LEAD or SPAM.',
    'SPAM = B2B sales pitch, business loans/MCA/funding/backing, partnerships or synergy,',
    'AI voice receptionist or chatbot sales pitch, SEO/marketing/lead generation/medical billing/SaaS pitch,',
    'or asking who the right person is to talk to about a business offer.',
    'REAL_LEAD = patient or family member asking about functional medicine, primary care, hormones,',
    'thyroid, diabetes, weight loss, fatigue, neuropathy, insurance, pricing, or booking an appointment.',
    'When in doubt, ALWAYS output REAL_LEAD.',
    'Reply ONLY with JSON: {"verdict": "REAL_LEAD" or "SPAM", "reason": "short 1-sentence reason"}.',
    '',
    `Name: ${firstName} ${lastName}`,
    `Email: ${email}`,
    `Message: ${cleanDetails}`
  ].join('\n');

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json', temperature: 0 }
        })
      }
    );

    if (!res.ok) {
      return { verdict: 'REAL_LEAD', reason: 'Classifier API fallback' };
    }

    const data = await res.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const parsed = JSON.parse(rawText);
    if (parsed?.verdict === 'SPAM') {
      return {
        verdict: 'SPAM',
        reason: parsed.reason || 'Flagged as B2B or sales pitch spam'
      };
    }
    return { verdict: 'REAL_LEAD', reason: parsed?.reason || 'Patient inquiry' };
  } catch {
    return { verdict: 'REAL_LEAD', reason: 'Classifier fallback' };
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;

  try {
    const url = new URL(request.url);
    const formType = url.searchParams.get('type') === 'contact' ? 'contact' : 'lead';
    const targetWebhook = formType === 'contact' ? env.MAKE_CONTACT_WEBHOOK : env.MAKE_LEAD_WEBHOOK;

    if (!targetWebhook) {
      return new Response(JSON.stringify({ ok: false, error: 'Server configuration error' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    const formData = await request.formData();

    // 1. Honeypot check
    const hpLead = (formData.get('clinic_ref_code') || '').toString().trim();
    const hpContact = (formData.get('office_internal_code') || '').toString().trim();
    if (hpLead.length > 0 || hpContact.length > 0) {
      return new Response(JSON.stringify({ ok: true, filtered: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    // 2. Mandatory field validation
    const firstName = (formData.get('first_name') || formData.get('name-1') || '').toString().trim();
    const lastName = (formData.get('last_name') || formData.get('name-2') || '').toString().trim();
    const email = (formData.get('email') || formData.get('email-1') || '').toString().trim();
    const phone = (formData.get('phone') || formData.get('phone-1') || '').toString().trim();
    const cleanPhone = phone.replace(/\D/g, '');

    if (!firstName || !lastName || !email || !cleanPhone) {
      return new Response(JSON.stringify({ ok: false, error: 'Missing required fields' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (!email.includes('@') || !email.includes('.')) {
      return new Response(JSON.stringify({ ok: false, error: 'Invalid email address' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (/\d/.test(firstName) || /\d/.test(lastName)) {
      return new Response(JSON.stringify({ ok: true, filtered: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (cleanPhone.length < 10 || cleanPhone.length > 11 || (cleanPhone.length === 11 && !cleanPhone.startsWith('1'))) {
      return new Response(JSON.stringify({ ok: true, filtered: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    // 3. Cloudflare Turnstile Server-Side Verification
    const turnstileToken = (formData.get('cf-turnstile-response') || '').toString().trim();
    if (!turnstileToken) {
      return new Response(JSON.stringify({ ok: false, error: 'Verification token missing' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (env.TURNSTILE_SECRET_KEY) {
      const ip = request.headers.get('CF-Connecting-IP') || '';
      const verifyBody = new URLSearchParams();
      verifyBody.append('secret', env.TURNSTILE_SECRET_KEY);
      verifyBody.append('response', turnstileToken);
      if (ip) verifyBody.append('remoteip', ip);

      const verifyRes = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        body: verifyBody
      });
      const verifyOutcome = await verifyRes.json();

      if (!verifyOutcome.success) {
        return new Response(JSON.stringify({ ok: false, error: 'Turnstile verification failed' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    }

    // 4. Clean internal anti-spam keys before forwarding to Make
    formData.delete('cf-turnstile-response');
    formData.delete('clinic_ref_code');
    formData.delete('office_internal_code');

    // 5. Gemini AI B2B Spam Classification & Quarantine
    const details = (
      formData.get('health_details') ||
      formData.get('textarea-1') ||
      formData.get('textarea_1') ||
      ''
    ).toString();
    const classification = await classifyLead(firstName, lastName, email, details, env.GEMINI_API_KEY);

    if (classification.verdict === 'SPAM' && env.QUARANTINE_LEADS && env.APPROVE_SECRET) {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const kvKey = `quarantine-${id}`;
      const serializedFields = {};
      for (const [k, v] of formData.entries()) {
        if (typeof v === 'string') {
          serializedFields[k] = v;
        }
      }

      await env.QUARANTINE_LEADS.put(
        kvKey,
        JSON.stringify({ formType, fields: serializedFields }),
        { expirationTtl: 604800 }
      );

      const sig = await signId(id, env.APPROVE_SECRET);
      const approveUrl = `${url.origin}/api/approve-lead?id=${encodeURIComponent(id)}&sig=${encodeURIComponent(sig)}`;

      formData.set('spam_status', 'SPAM');
      formData.set('spam_reason', classification.reason);
      formData.set('approve_url', approveUrl);
    } else {
      formData.set('spam_status', 'CLEAN');
      formData.set('spam_reason', classification.reason);
      formData.set('approve_url', '');
    }

    const makeResponse = await fetch(targetWebhook, {
      method: 'POST',
      body: formData
    });

    if (!makeResponse.ok) {
      return new Response(JSON.stringify({ ok: false, error: `Upstream status ${makeResponse.status}` }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  } catch (err) {
    return new Response(JSON.stringify({ ok: false, error: 'Invalid request' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    });
  }
}
