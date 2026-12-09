import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, stripe-signature",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";

async function sbRest(path: string, opts: RequestInit = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...opts,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
      ...(opts.headers || {}),
    },
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { ok: res.ok, status: res.status, body };
}

async function verifySuperAdmin(req: Request) {
  const auth = req.headers.get("authorization") || "";
  if (!auth.startsWith("Bearer ")) return null;
  const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: SERVICE_KEY, Authorization: auth },
  });
  if (!userRes.ok) return null;
  const user = await userRes.json();
  const role = user?.app_metadata?.role || user?.user_metadata?.role || "";
  if (role === "SUPER_ADMIN") return user;
  const dbUser = await sbRest(`users?id=eq.${encodeURIComponent(user.id)}&select=role`);
  if (Array.isArray(dbUser.body) && dbUser.body[0]?.role === "SUPER_ADMIN") return user;
  return null;
}

async function getPlatformIntegration(id: string) {
  const res = await sbRest(`platform_integrations?id=eq.${encodeURIComponent(id)}&select=*`);
  if (!res.ok || !Array.isArray(res.body) || !res.body[0]) return null;
  return res.body[0];
}

async function fetchWallbitOverview(apiKey: string) {
  const headers = { "X-API-Key": apiKey, Accept: "application/json" };
  const [balRes, txRes] = await Promise.all([
    fetch("https://api.wallbit.io/api/public/v1/balance/checking", {
      headers,
      signal: AbortSignal.timeout(12000),
    }),
    fetch("https://api.wallbit.io/api/public/v1/transactions", {
      headers,
      signal: AbortSignal.timeout(12000),
    }).catch(() => null),
  ]);

  const balJson = await balRes.json().catch(() => ({}));
  if (!balRes.ok) {
    throw new Error(balJson?.message || balJson?.error || `Wallbit respondió HTTP ${balRes.status}`);
  }

  const rawBalances = Array.isArray(balJson?.data) ? balJson.data : (Array.isArray(balJson) ? balJson : []);
  const balances = rawBalances.map((b: any) => ({
    provider: "wallbit",
    currency: String(b.currency || "USD").toUpperCase(),
    available: Number(b.balance ?? b.available ?? 0),
    pending: 0,
  }));

  let transactions: any[] = [];
  if (txRes && txRes.ok) {
    const txJson = await txRes.json().catch(() => ({}));
    const rawTx = Array.isArray(txJson?.data) ? txJson.data : (Array.isArray(txJson) ? txJson : []);
    transactions = rawTx.slice(0, 40).map((t: any) => ({
      provider: "wallbit",
      externalRef: String(t.id || t.uuid || t.reference || ""),
      amount: Number(t.amount ?? t.total ?? 0),
      currency: String(t.currency || "USD").toUpperCase(),
      type: String(t.type || t.direction || t.status || "MOVEMENT"),
      status: String(t.status || "COMPLETED").toUpperCase(),
      description: String(t.description || t.memo || t.sender || t.concept || "Movimiento Wallbit"),
      createdAt: t.created_at || t.createdAt || t.date || new Date().toISOString(),
    }));
  }

  return { balances, transactions };
}

async function fetchStripeOverview(secretKey: string) {
  const headers = { Authorization: `Bearer ${secretKey}` };
  const [balRes, txRes] = await Promise.all([
    fetch("https://api.stripe.com/v1/balance", {
      headers,
      signal: AbortSignal.timeout(12000),
    }),
    fetch("https://api.stripe.com/v1/balance_transactions?limit=30", {
      headers,
      signal: AbortSignal.timeout(12000),
    }).catch(() => null),
  ]);

  const balJson = await balRes.json().catch(() => ({}));
  if (!balRes.ok) {
    throw new Error(balJson?.error?.message || `Stripe respondió HTTP ${balRes.status}`);
  }

  const availMap = new Map<string, { available: number; pending: number }>();
  for (const b of balJson.available || []) {
    const cur = String(b.currency || "usd").toUpperCase();
    const prev = availMap.get(cur) || { available: 0, pending: 0 };
    prev.available += Number(b.amount || 0) / 100;
    availMap.set(cur, prev);
  }
  for (const b of balJson.pending || []) {
    const cur = String(b.currency || "usd").toUpperCase();
    const prev = availMap.get(cur) || { available: 0, pending: 0 };
    prev.pending += Number(b.amount || 0) / 100;
    availMap.set(cur, prev);
  }
  const balances = Array.from(availMap.entries()).map(([currency, v]) => ({
    provider: "stripe",
    currency,
    available: v.available,
    pending: v.pending,
  }));

  let transactions: any[] = [];
  if (txRes && txRes.ok) {
    const txJson = await txRes.json().catch(() => ({}));
    transactions = (txJson.data || []).map((t: any) => ({
      provider: "stripe",
      externalRef: String(t.id || ""),
      amount: Number(t.amount || 0) / 100,
      currency: String(t.currency || "usd").toUpperCase(),
      type: String(t.type || "charge").toUpperCase(),
      status: String(t.status || "available").toUpperCase(),
      description: String(t.description || `Stripe ${t.type || "pago"}`),
      createdAt: t.created ? new Date(t.created * 1000).toISOString() : new Date().toISOString(),
    }));
  }

  return { balances, transactions };
}

async function createStripeCheckout(secretKey: string, payload: any) {
  const { workspaceId, workspaceName, amount, currency, periodMonth, originUrl } = payload;
  const cur = String(currency || "USD").toLowerCase();
  const unitAmount = Math.round(Number(amount || 0) * 100);
  if (!unitAmount || unitAmount <= 0) throw new Error("El monto debe ser mayor a 0.");

  const baseUrl = String(originUrl || "https://abundance-clinic-os.vercel.app").replace(/\/$/, "");
  const form = new URLSearchParams();
  form.set("mode", "payment");
  form.set("success_url", `${baseUrl}/?saas_paid=1&ws=${encodeURIComponent(workspaceId)}`);
  form.set("cancel_url", `${baseUrl}/?saas_paid=0&ws=${encodeURIComponent(workspaceId)}`);
  form.set("line_items[0][price_data][currency]", cur);
  form.set("line_items[0][price_data][unit_amount]", String(unitAmount));
  form.set("line_items[0][price_data][product_data][name]", `Suscripción Clínica · ${workspaceName || workspaceId}`);
  form.set("line_items[0][price_data][product_data][description]", `Abono mensual período ${periodMonth}`);
  form.set("line_items[0][quantity]", "1");
  form.set("metadata[workspace_id]", String(workspaceId));
  form.set("metadata[period_month]", String(periodMonth));

  const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.url) {
    throw new Error(data?.error?.message || "No se pudo crear el link de pago en Stripe.");
  }
  return { sessionId: data.id, url: data.url };
}

async function verifyStripeWebhook(req: Request, rawBody: string, secret: string) {
  const sigHeader = req.headers.get("stripe-signature") || "";
  const parts = Object.fromEntries(sigHeader.split(",").map((kv) => kv.split("=")));
  const timestamp = parts.t;
  const v1 = parts.v1;
  if (!timestamp || !v1) return false;
  const signedPayload = `${timestamp}.${rawBody}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signedPayload));
  const computed = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return computed === v1;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const url = new URL(req.url);
    const queryAction = url.searchParams.get("action");

    // Stripe Webhook (no user JWT, verified via Stripe-Signature)
    if (queryAction === "stripe-webhook" && req.method === "POST") {
      const rawBody = await req.text();
      const stripeCfg = await getPlatformIntegration("stripe");
      const whSecret = stripeCfg?.config?.webhookSecret;
      if (whSecret) {
        const valid = await verifyStripeWebhook(req, rawBody, whSecret);
        if (!valid) return json({ error: "Firma de webhook Stripe inválida." }, 403);
      }
      const evt = JSON.parse(rawBody);
      if (evt?.type === "checkout.session.completed") {
        const session = evt.data?.object || {};
        const wsId = session.metadata?.workspace_id;
        const periodMonth = session.metadata?.period_month || new Date().toISOString().slice(0, 7);
        const amount = Number(session.amount_total || 0) / 100;
        const currency = String(session.currency || "usd").toUpperCase();
        const extRef = String(session.id || "");
        if (wsId && extRef) {
          await sbRest(`saas_payments?provider=eq.stripe&external_ref=eq.${encodeURIComponent(extRef)}`, {
            method: "PATCH",
            body: JSON.stringify({ status: "CONFIRMED", paid_at: new Date().toISOString() }),
          });
          // Ensure row exists if created outside app
          await sbRest("saas_payments", {
            method: "POST",
            headers: { Prefer: "resolution=ignore-duplicates" },
            body: JSON.stringify({
              workspace_id: wsId,
              amount,
              currency,
              provider: "stripe",
              external_ref: extRef,
              period_month: periodMonth,
              status: "CONFIRMED",
              paid_at: new Date().toISOString(),
              notes: "Confirmado automáticamente por Webhook Stripe",
            }),
          });
        }
      }
      return json({ received: true });
    }

    const adminUser = await verifySuperAdmin(req);
    if (!adminUser) return json({ error: "Acceso restringido a Super Admin." }, 403);

    const body = await req.json().catch(() => ({}));
    const action = body?.action || queryAction;

    if (action === "test-connection") {
      const provider = body.provider;
      const integ = await getPlatformIntegration(provider);
      const cfg = body.config || integ?.config || {};
      if (provider === "wallbit") {
        if (!cfg.apiKey) return json({ error: "Falta ingresar la API Key de Wallbit." }, 400);
        const overview = await fetchWallbitOverview(cfg.apiKey);
        return json({ ok: true, message: "Wallbit conectado correctamente.", balances: overview.balances });
      }
      if (provider === "stripe") {
        if (!cfg.secretKey) return json({ error: "Falta ingresar la Secret Key de Stripe." }, 400);
        const overview = await fetchStripeOverview(cfg.secretKey);
        return json({ ok: true, message: "Stripe conectado correctamente.", balances: overview.balances });
      }
      return json({ error: "Proveedor no soportado." }, 400);
    }

    if (action === "wallet-overview") {
      const [wb, st] = await Promise.all([
        getPlatformIntegration("wallbit"),
        getPlatformIntegration("stripe"),
      ]);
      const balances: any[] = [];
      const transactions: any[] = [];
      const errors: Record<string, string> = {};

      if (wb?.status === "CONNECTED" && wb?.config?.apiKey) {
        try {
          const data = await fetchWallbitOverview(wb.config.apiKey);
          balances.push(...data.balances);
          transactions.push(...data.transactions);
        } catch (err: any) {
          errors.wallbit = err.message || "Error consultando Wallbit";
        }
      }

      if (st?.status === "CONNECTED" && st?.config?.secretKey) {
        try {
          const data = await fetchStripeOverview(st.config.secretKey);
          balances.push(...data.balances);
          transactions.push(...data.transactions);
        } catch (err: any) {
          errors.stripe = err.message || "Error consultando Stripe";
        }
      }

      transactions.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      return json({ ok: true, balances, transactions, errors });
    }

    if (action === "create-payment-link") {
      const { provider, workspaceId, workspaceName, amount, currency, periodMonth, originUrl } = body;
      if (provider === "stripe") {
        const st = await getPlatformIntegration("stripe");
        if (!st || st.status !== "CONNECTED" || !st.config?.secretKey) {
          return json({ error: "Stripe no está conectado en Conexiones e Integraciones." }, 400);
        }
        const session = await createStripeCheckout(st.config.secretKey, {
          workspaceId,
          workspaceName,
          amount,
          currency,
          periodMonth,
          originUrl,
        });
        await sbRest("saas_payments", {
          method: "POST",
          body: JSON.stringify({
            workspace_id: workspaceId,
            amount: Number(amount),
            currency: String(currency || "USD").toUpperCase(),
            provider: "stripe",
            external_ref: session.sessionId,
            payment_link_url: session.url,
            period_month: periodMonth,
            status: "PENDING",
            notes: `Link de pago Stripe generado (${periodMonth})`,
          }),
        });
        return json({ ok: true, provider: "stripe", url: session.url, externalRef: session.sessionId });
      }

      if (provider === "wallbit") {
        const wb = await getPlatformIntegration("wallbit");
        const cfg = wb?.config || {};
        const refCode = `WB-${String(workspaceId).slice(-6).toUpperCase()}-${String(periodMonth).replace("-", "")}`;
        await sbRest("saas_payments", {
          method: "POST",
          body: JSON.stringify({
            workspace_id: workspaceId,
            amount: Number(amount),
            currency: String(currency || "USD").toUpperCase(),
            provider: "wallbit",
            external_ref: refCode,
            period_month: periodMonth,
            status: "PENDING",
            notes: `Solicitud de transferencia Wallbit (${refCode})`,
          }),
        });
        return json({
          ok: true,
          provider: "wallbit",
          reference: refCode,
          wallbitDetails: {
            aliasArs: cfg.aliasArs || "",
            cvuArs: cfg.cvuArs || "",
            achAccount: cfg.achAccount || "",
            achRouting: cfg.achRouting || "",
            holderName: cfg.holderName || "",
          },
        });
      }

      return json({ error: "Proveedor inválido." }, 400);
    }

    return json({ error: "Acción no reconocida." }, 400);
  } catch (err: any) {
    return json({ error: err?.message || "Error interno en saas-billing." }, 500);
  }
});
