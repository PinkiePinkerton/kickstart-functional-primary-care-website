/**
 * Cloudflare Pages Function: /api/submit
 * Server-side proxy for KickStart Functional Primary Care forms.
 * Keeps Make.com webhook URLs hidden from scrapers, enforces Turnstile + field validation,
 * and forwards valid multipart/form-data payloads (including insurance card files) to Make.
 */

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
