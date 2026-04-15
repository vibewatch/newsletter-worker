// Newsletter subscription worker — Cloudflare Workers + D1 + Brevo
// Endpoints:
//   POST /api/subscribe       — double opt-in subscribe
//   GET  /api/confirm?token=  — confirm email
//   GET  /api/unsubscribe?token= — one-click unsubscribe
//   POST /api/send            — send newsletter to all active subscribers (API-key protected)

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const corsHeaders = getCorsHeaders(env);

    // Handle CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    try {
      const path = url.pathname;

      if (path === "/api/subscribe" && request.method === "POST") {
        return withCors(await handleSubscribe(request, env), corsHeaders);
      }
      if (path === "/api/confirm" && request.method === "GET") {
        return await handleConfirm(url, env);
      }
      if (path === "/api/unsubscribe" && request.method === "GET") {
        return await handleUnsubscribe(url, env);
      }
      if (path === "/api/send" && request.method === "POST") {
        return withCors(await handleSend(request, env), corsHeaders);
      }

      return new Response("Not found", { status: 404 });
    } catch (err) {
      console.error("Worker error:", err);
      return withCors(
        jsonResponse({ error: "Internal server error" }, 500),
        corsHeaders,
      );
    }
  },
};

// ── Subscribe ────────────────────────────────────────────────

async function handleSubscribe(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }

  const email = (body.email || "").trim().toLowerCase();
  if (!isValidEmail(email)) {
    return jsonResponse({ error: "Invalid email address" }, 400);
  }

  // Check if already subscribed
  const existing = await env.DB.prepare(
    "SELECT id, status FROM subscribers WHERE email = ?",
  )
    .bind(email)
    .first();

  if (existing) {
    if (existing.status === "active") {
      return jsonResponse({ message: "Already subscribed" });
    }
    if (existing.status === "pending") {
      return jsonResponse({ message: "Confirmation email already sent. Please check your inbox." });
    }
    // Re-subscribe (was unsubscribed) — update with new token
    const token = crypto.randomUUID();
    await env.DB.prepare(
      "UPDATE subscribers SET token = ?, status = 'pending', unsubscribed_at = NULL WHERE id = ?",
    )
      .bind(token, existing.id)
      .run();
    await sendConfirmationEmail(email, token, env);
    return jsonResponse({ message: "Confirmation email sent. Please check your inbox." });
  }

  // New subscriber
  const token = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO subscribers (email, token, status) VALUES (?, ?, 'pending')",
  )
    .bind(email, token)
    .run();

  await sendConfirmationEmail(email, token, env);
  return jsonResponse({ message: "Confirmation email sent. Please check your inbox." });
}

// ── Confirm ──────────────────────────────────────────────────

async function handleConfirm(url, env) {
  const token = url.searchParams.get("token");
  if (!token) {
    return htmlResponse("Missing token.", 400);
  }

  const sub = await env.DB.prepare(
    "SELECT id, status FROM subscribers WHERE token = ?",
  )
    .bind(token)
    .first();

  if (!sub) {
    return htmlResponse("Invalid or expired link.", 404);
  }

  if (sub.status === "active") {
    return redirectToSite(env, "?subscribed=already");
  }

  await env.DB.prepare(
    "UPDATE subscribers SET status = 'active', confirmed_at = datetime('now') WHERE id = ?",
  )
    .bind(sub.id)
    .run();

  return redirectToSite(env, "?subscribed=confirmed");
}

// ── Unsubscribe ──────────────────────────────────────────────

async function handleUnsubscribe(url, env) {
  const token = url.searchParams.get("token");
  if (!token) {
    return htmlResponse("Missing token.", 400);
  }

  const sub = await env.DB.prepare(
    "SELECT id, status FROM subscribers WHERE token = ?",
  )
    .bind(token)
    .first();

  if (!sub) {
    return htmlResponse("Invalid link.", 404);
  }

  if (sub.status === "unsubscribed") {
    return htmlResponse(unsubscribePage("You are already unsubscribed."));
  }

  await env.DB.prepare(
    "UPDATE subscribers SET status = 'unsubscribed', unsubscribed_at = datetime('now') WHERE id = ?",
  )
    .bind(sub.id)
    .run();

  return htmlResponse(unsubscribePage("You have been unsubscribed successfully."));
}

// ── Send Newsletter ──────────────────────────────────────────

async function handleSend(request, env) {
  // API key auth
  const authHeader = request.headers.get("Authorization");
  if (!authHeader || authHeader !== `Bearer ${env.SEND_API_KEY}`) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }

  const { subject, html_body } = body;
  if (!subject || !html_body) {
    return jsonResponse({ error: "subject and html_body are required" }, 400);
  }

  // Fetch all active subscribers
  const { results } = await env.DB.prepare(
    "SELECT email, token FROM subscribers WHERE status = 'active'",
  ).all();

  if (!results || results.length === 0) {
    return jsonResponse({ message: "No active subscribers", sent: 0 });
  }

  // Send in batches of 50
  const BATCH_SIZE = 50;
  let sent = 0;
  let failed = 0;

  for (let i = 0; i < results.length; i += BATCH_SIZE) {
    const batch = results.slice(i, i + BATCH_SIZE);
    const promises = batch.map((sub) => {
      const unsubscribeUrl = `${env.WORKER_URL}/api/unsubscribe?token=${sub.token}`;
      const personalizedHtml = html_body.replace(
        "{{UNSUBSCRIBE_URL}}",
        unsubscribeUrl,
      ) + `\n<p style="font-size:12px;color:#999;text-align:center;margin-top:32px;"><a href="${unsubscribeUrl}" style="color:#999;">Unsubscribe</a></p>`;

      return sendEmail(
        sub.email,
        subject,
        personalizedHtml,
        unsubscribeUrl,
        env,
      )
        .then(() => { sent++; })
        .catch((err) => {
          console.error(`Failed to send to ${sub.email}:`, err);
          failed++;
        });
    });
    await Promise.all(promises);
  }

  return jsonResponse({ message: "Newsletter sent", sent, failed });
}

// ── Brevo Email Helpers ──────────────────────────────────────

async function sendConfirmationEmail(email, token, env) {
  const confirmUrl = `${env.WORKER_URL}/api/confirm?token=${token}`;
  const html = `
<!DOCTYPE html>
<html><body style="font-family: -apple-system, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; padding: 32px 16px; color: #141413;">
  <h2 style="color: #c96442;">Confirm your subscription</h2>
  <p>Thanks for subscribing to <strong>${env.FROM_NAME}</strong>!</p>
  <p>Please click the button below to confirm your email address:</p>
  <p style="text-align: center; margin: 32px 0;">
    <a href="${confirmUrl}" style="background: #c96442; color: #fff; padding: 12px 32px; border-radius: 6px; text-decoration: none; font-weight: 600;">Confirm Subscription</a>
  </p>
  <p style="font-size: 13px; color: #5e5d59;">If you didn't subscribe, you can safely ignore this email.</p>
</body></html>`;

  await sendEmail(email, `Confirm your subscription to ${env.FROM_NAME}`, html, null, env);
}

async function sendEmail(to, subject, htmlContent, unsubscribeUrl, env) {
  const payload = {
    sender: { name: env.FROM_NAME, email: env.FROM_EMAIL },
    to: [{ email: to }],
    subject,
    htmlContent,
  };

  if (unsubscribeUrl) {
    payload.headers = {
      "List-Unsubscribe": `<${unsubscribeUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    };
  }

  const resp = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      "api-key": env.BREVO_API_KEY,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Brevo API error ${resp.status}: ${text}`);
  }
}

// ── Utilities ────────────────────────────────────────────────

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

function getCorsHeaders(env) {
  return {
    "Access-Control-Allow-Origin": env.SITE_URL,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };
}

function withCors(response, corsHeaders) {
  const newHeaders = new Headers(response.headers);
  for (const [k, v] of Object.entries(corsHeaders)) {
    newHeaders.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    headers: newHeaders,
  });
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: { "Content-Type": "text/html;charset=UTF-8" },
  });
}

function redirectToSite(env, query = "") {
  return Response.redirect(`${env.SITE_URL}/${query}`, 302);
}

function unsubscribePage(message) {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Unsubscribe</title></head>
<body style="font-family: -apple-system, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 80px auto; padding: 16px; text-align: center; color: #141413;">
  <h2>${message}</h2>
  <p style="margin-top: 24px;"><a href="${message.includes("successfully") ? "" : "javascript:history.back()"}" style="color: #c96442;">Back to site</a></p>
</body></html>`;
}
