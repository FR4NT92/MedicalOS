-- Super Admin Platform Integrations (Wallbit & Stripe) + SaaS Clinic Subscriptions & Payments

CREATE TABLE IF NOT EXISTS public.platform_integrations (
  id text PRIMARY KEY,
  name text NOT NULL,
  category text NOT NULL,
  initials text NOT NULL,
  description text NOT NULL,
  status text NOT NULL DEFAULT 'NOT_CONNECTED' CHECK (status IN ('NOT_CONNECTED', 'CONNECTED', 'ERROR')),
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.platform_integrations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS super_admin_only_platform_integrations ON public.platform_integrations;
CREATE POLICY super_admin_only_platform_integrations
  ON public.platform_integrations
  FOR ALL
  USING ((SELECT public.is_super_admin()))
  WITH CHECK ((SELECT public.is_super_admin()));

INSERT INTO public.platform_integrations (id, name, category, initials, description, status, config)
VALUES
  (
    'wallbit',
    'Wallbit (Billetera USD / ARS)',
    'Billetera & Tesorería Multi-Moneda',
    'WB',
    'Conecta tu cuenta Wallbit por API Key para consultar saldos USD/ARS en vivo, ver ingresos y conciliar transferencias de clínicas.',
    'NOT_CONNECTED',
    '{}'::jsonb
  ),
  (
    'stripe',
    'Stripe (Cobros & Suscripciones)',
    'Pasarela Internacional USD / ARS',
    'ST',
    'Genera links de pago y checkout de suscripciones mensuales en USD/ARS con conciliación automática por webhook.',
    'NOT_CONNECTED',
    '{}'::jsonb
  ),
  (
    'ai',
    'Proveedor de Inteligencia Artificial',
    'IA Clínica & Copiloto',
    'IA',
    'Configura la API Key global de OpenAI, Anthropic o Gemini para el copiloto clínico, dictado y resúmenes.',
    'NOT_CONNECTED',
    '{}'::jsonb
  )
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.saas_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id text NOT NULL UNIQUE REFERENCES public.workspaces(id) ON DELETE CASCADE,
  plan_name text NOT NULL DEFAULT 'Plan Profesional',
  currency text NOT NULL DEFAULT 'USD' CHECK (currency IN ('USD', 'ARS')),
  monthly_amount numeric(12,2) NOT NULL DEFAULT 0 CHECK (monthly_amount >= 0),
  billing_day integer NOT NULL DEFAULT 5 CHECK (billing_day BETWEEN 1 AND 28),
  next_due_date date NOT NULL DEFAULT ((date_trunc('month', now()) + interval '1 month' + interval '4 days')::date),
  preferred_gateway text NOT NULL DEFAULT 'wallbit' CHECK (preferred_gateway IN ('wallbit', 'stripe', 'manual')),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'PENDING', 'PAST_DUE', 'PAUSED')),
  notes text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_saas_subscriptions_status_due
  ON public.saas_subscriptions (status, next_due_date);

ALTER TABLE public.saas_subscriptions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS super_admin_only_saas_subscriptions ON public.saas_subscriptions;
CREATE POLICY super_admin_only_saas_subscriptions
  ON public.saas_subscriptions
  FOR ALL
  USING ((SELECT public.is_super_admin()))
  WITH CHECK ((SELECT public.is_super_admin()));

INSERT INTO public.saas_subscriptions (workspace_id, plan_name, currency, monthly_amount, billing_day, status)
SELECT w.id, 'Plan Clínica Pro', 'USD', 0, 5, CASE WHEN w.status = 'PAUSED' THEN 'PAUSED' ELSE 'ACTIVE' END
FROM public.workspaces w
ON CONFLICT (workspace_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.saas_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id text NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  subscription_id uuid REFERENCES public.saas_subscriptions(id) ON DELETE SET NULL,
  amount numeric(12,2) NOT NULL CHECK (amount >= 0),
  currency text NOT NULL DEFAULT 'USD' CHECK (currency IN ('USD', 'ARS')),
  provider text NOT NULL DEFAULT 'wallbit' CHECK (provider IN ('wallbit', 'stripe', 'manual')),
  external_ref text,
  payment_link_url text,
  period_month text NOT NULL,
  status text NOT NULL DEFAULT 'CONFIRMED' CHECK (status IN ('PENDING', 'CONFIRMED', 'FAILED', 'REFUNDED')),
  paid_at timestamptz NOT NULL DEFAULT now(),
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_saas_payments_workspace_paid
  ON public.saas_payments (workspace_id, paid_at DESC);

CREATE INDEX IF NOT EXISTS idx_saas_payments_status_period
  ON public.saas_payments (status, period_month);

CREATE UNIQUE INDEX IF NOT EXISTS idx_saas_payments_provider_extref_uniq
  ON public.saas_payments (provider, external_ref)
  WHERE external_ref IS NOT NULL AND external_ref <> '';

ALTER TABLE public.saas_payments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS super_admin_only_saas_payments ON public.saas_payments;
CREATE POLICY super_admin_only_saas_payments
  ON public.saas_payments
  FOR ALL
  USING ((SELECT public.is_super_admin()))
  WITH CHECK ((SELECT public.is_super_admin()));
