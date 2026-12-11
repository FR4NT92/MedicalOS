-- Allow DOCTOR, CLINIC_ADMIN, and ADMIN (for their own workspace) as well as SUPER_ADMIN to create clinic team members

CREATE OR REPLACE FUNCTION public.create_clinic_user(
  p_email text,
  p_password text,
  p_name text,
  p_workspace_id text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
AS $function$
DECLARE
  v_user_id uuid := gen_random_uuid();
  v_pw_hash text := crypt(p_password, gen_salt('bf', 10));
  v_claims text := current_setting('request.jwt.claims', true);
  v_caller_role text := '';
  v_caller_ws text := '';
BEGIN
  IF v_claims IS NOT NULL AND v_claims <> '' AND NOT public.is_super_admin() THEN
    SELECT COALESCE(u.role, ''), COALESCE(u.workspace_id, '')
      INTO v_caller_role, v_caller_ws
    FROM public.users u
    WHERE u.id = auth.uid()::text
    LIMIT 1;

    IF v_caller_ws = '' THEN
      v_caller_ws := COALESCE(public.current_workspace_id(), '');
    END IF;

    IF NOT (
      v_caller_ws = p_workspace_id
      AND v_caller_role IN ('DOCTOR', 'CLINIC_ADMIN', 'ADMIN')
    ) THEN
      RAISE EXCEPTION 'Solo un médico o administrador de la clínica puede crear miembros del equipo.';
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM auth.users WHERE email = lower(p_email)) THEN
    RAISE EXCEPTION 'Ya existe un usuario registrado con ese correo electrónico.';
  END IF;

  INSERT INTO auth.users (
    instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
    raw_app_meta_data, raw_user_meta_data, is_super_admin, created_at, updated_at,
    email_change, phone_change, recovery_token, confirmation_token, phone_change_token,
    email_change_token_new, reauthentication_token, email_change_token_current, email_change_confirm_status
  ) VALUES (
    '00000000-0000-0000-0000-000000000000',
    v_user_id,
    'authenticated',
    'authenticated',
    lower(p_email),
    v_pw_hash,
    NOW(),
    jsonb_build_object('provider', 'email', 'providers', json_build_array('email'), 'role', 'RECEPTIONIST', 'workspace_id', p_workspace_id),
    jsonb_build_object('name', p_name, 'role', 'RECEPTIONIST', 'workspace_id', p_workspace_id, 'email_verified', true),
    null,
    NOW(),
    NOW(),
    '', '', '', '', '', '', '', '', 0
  );

  INSERT INTO auth.identities (
    id, user_id, identity_data, provider, provider_id, last_sign_in_at, created_at, updated_at
  ) VALUES (
    gen_random_uuid(),
    v_user_id,
    jsonb_build_object('sub', v_user_id::text, 'email', lower(p_email), 'email_verified', true),
    'email',
    v_user_id::text,
    NOW(),
    NOW(),
    NOW()
  );

  DELETE FROM public.users WHERE email = lower(p_email);
  INSERT INTO public.users (id, workspace_id, role, email, name, salt, password_hash, created_at)
  VALUES (v_user_id::text, p_workspace_id, 'RECEPTIONIST', lower(p_email), p_name, 'supabase_managed', v_pw_hash, NOW());

  RETURN jsonb_build_object('id', v_user_id, 'email', p_email, 'workspace_id', p_workspace_id);
END;
$function$;
