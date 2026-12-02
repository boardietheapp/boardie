CREATE TABLE public.team_workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  billing_name text NOT NULL DEFAULT '',
  billing_email text NOT NULL DEFAULT '',
  billing_address text NOT NULL DEFAULT '',
  tax_identifier text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.team_workspace_members (
  workspace_id uuid NOT NULL REFERENCES public.team_workspaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE public.team_workspace_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.team_workspaces(id) ON DELETE CASCADE,
  email text NOT NULL CHECK (email = lower(btrim(email))),
  role text NOT NULL CHECK (role IN ('editor', 'viewer')),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_by uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz
);

CREATE INDEX team_workspace_members_user_id_idx ON public.team_workspace_members (user_id);
CREATE INDEX team_workspace_invites_workspace_email_idx
  ON public.team_workspace_invites (workspace_id, email)
  WHERE accepted_at IS NULL;

ALTER TABLE public.team_workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_workspace_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_workspace_invites ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.team_workspaces, public.team_workspace_members, public.team_workspace_invites
  FROM PUBLIC, anon, authenticated;
GRANT SELECT (id, owner_id, name, created_at, updated_at)
  ON TABLE public.team_workspaces TO authenticated;
GRANT SELECT ON TABLE public.team_workspace_members TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.team_workspaces, public.team_workspace_members, public.team_workspace_invites
  TO service_role;

CREATE OR REPLACE FUNCTION public.is_team_workspace_member(p_workspace_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.team_workspace_members member
    WHERE member.workspace_id = p_workspace_id
      AND member.user_id = (SELECT auth.uid())
  );
$function$;

CREATE OR REPLACE FUNCTION public.is_team_workspace_editor(p_workspace_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.team_workspace_members member
    WHERE member.workspace_id = p_workspace_id
      AND member.user_id = (SELECT auth.uid())
      AND member.role IN ('owner', 'editor')
  );
$function$;

CREATE OR REPLACE FUNCTION public.effective_paid_tier(p_user_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
  SELECT COALESCE((
    SELECT CASE
      WHEN entitlement.status = 'active'
        AND (entitlement.expires_at IS NULL OR entitlement.expires_at > now())
      THEN entitlement.tier_key
      ELSE 'free'
    END
    FROM public.entitlements entitlement
    WHERE entitlement.user_id = p_user_id
      AND entitlement.tier_key IN ('pro', 'team')
    ORDER BY entitlement.granted_at DESC NULLS LAST, entitlement.id DESC
    LIMIT 1
  ), 'free');
$function$;

CREATE OR REPLACE FUNCTION public.has_active_personal_tier(p_tier text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
  SELECT p_tier IN ('pro', 'team')
    AND public.effective_paid_tier((SELECT auth.uid())) = p_tier;
$function$;

CREATE OR REPLACE FUNCTION public.team_workspace_has_active_team_plan(p_workspace_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.team_workspaces workspace
    JOIN public.team_workspace_members member ON member.workspace_id = workspace.id
    WHERE workspace.id = p_workspace_id
      AND member.user_id = (SELECT auth.uid())
      AND member.role IN ('owner', 'editor')
      AND public.effective_paid_tier(workspace.owner_id) = 'team'
  );
$function$;

REVOKE ALL ON FUNCTION public.is_team_workspace_member(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_team_workspace_editor(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.effective_paid_tier(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.has_active_personal_tier(text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.team_workspace_has_active_team_plan(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_team_workspace_member(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_team_workspace_editor(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.has_active_personal_tier(text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.team_workspace_has_active_team_plan(uuid) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.create_team_workspace(
  p_owner_id uuid,
  p_name text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_workspace_id uuid;
BEGIN
  IF p_owner_id IS NULL OR p_name IS NULL OR length(btrim(p_name)) NOT BETWEEN 1 AND 120 THEN
    RAISE EXCEPTION 'A workspace name between 1 and 120 characters is required';
  END IF;
  IF public.effective_paid_tier(p_owner_id) <> 'team' THEN
    RAISE EXCEPTION 'An active Team subscription is required to create a workspace';
  END IF;

  INSERT INTO public.team_workspaces (owner_id, name)
  VALUES (p_owner_id, btrim(p_name))
  RETURNING id INTO v_workspace_id;

  INSERT INTO public.team_workspace_members (workspace_id, user_id, role)
  VALUES (v_workspace_id, p_owner_id, 'owner');
  RETURN v_workspace_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.create_team_workspace_invite(
  p_workspace_id uuid,
  p_owner_id uuid,
  p_email text,
  p_role text,
  p_token_hash text,
  p_expires_at timestamptz
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_member_count integer;
  v_pending_count integer;
  v_invite_id uuid;
BEGIN
  IF p_workspace_id IS NULL OR p_owner_id IS NULL
     OR p_email IS NULL OR p_email <> lower(btrim(p_email))
     OR p_role IS NULL OR p_role NOT IN ('editor', 'viewer')
     OR p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$'
     OR p_expires_at IS NULL OR p_expires_at <= now()
     OR p_expires_at > now() + interval '8 days' THEN
    RAISE EXCEPTION 'Invalid team invitation';
  END IF;

  PERFORM 1 FROM public.team_workspaces
  WHERE id = p_workspace_id AND owner_id = p_owner_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Team workspace not found for owner';
  END IF;

  IF public.effective_paid_tier(p_owner_id) <> 'team' THEN
    RAISE EXCEPTION 'An active Team subscription is required to invite members';
  END IF;

  DELETE FROM public.team_workspace_invites
  WHERE workspace_id = p_workspace_id
    AND email = p_email
    AND accepted_at IS NULL;

  SELECT count(*) INTO v_member_count
  FROM public.team_workspace_members
  WHERE workspace_id = p_workspace_id;
  SELECT count(*) INTO v_pending_count
  FROM public.team_workspace_invites
  WHERE workspace_id = p_workspace_id
    AND accepted_at IS NULL
    AND expires_at > now();
  IF v_member_count + v_pending_count >= 5 THEN
    RAISE EXCEPTION 'The Team plan includes up to 5 users, including the owner';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.team_workspace_members
    WHERE workspace_id = p_workspace_id
      AND user_id IN (SELECT id FROM auth.users WHERE lower(email) = p_email)
  ) THEN
    RAISE EXCEPTION 'This user is already a workspace member';
  END IF;

  INSERT INTO public.team_workspace_invites (
    workspace_id, email, role, token_hash, created_by, expires_at
  )
  VALUES (p_workspace_id, p_email, p_role, p_token_hash, p_owner_id, p_expires_at)
  RETURNING id INTO v_invite_id;
  RETURN v_invite_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.accept_team_workspace_invite(
  p_token_hash text,
  p_user_id uuid,
  p_user_email text
)
RETURNS TABLE (workspace_id uuid, workspace_name text, member_role text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_invite public.team_workspace_invites%ROWTYPE;
  v_workspace public.team_workspaces%ROWTYPE;
  v_member_count integer;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$'
     OR p_user_id IS NULL OR p_user_email IS NULL THEN
    RAISE EXCEPTION 'Invalid team invitation';
  END IF;

  SELECT * INTO v_invite
  FROM public.team_workspace_invites
  WHERE token_hash = p_token_hash;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This team invitation is invalid or expired';
  END IF;

  PERFORM 1 FROM public.team_workspaces
  WHERE id = v_invite.workspace_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This team workspace no longer exists';
  END IF;

  SELECT * INTO v_invite
  FROM public.team_workspace_invites
  WHERE token_hash = p_token_hash
  FOR UPDATE;
  IF NOT FOUND OR v_invite.accepted_at IS NOT NULL OR v_invite.expires_at <= now() THEN
    RAISE EXCEPTION 'This team invitation is invalid or expired';
  END IF;
  IF v_invite.email <> lower(btrim(p_user_email)) THEN
    RAISE EXCEPTION 'Sign in with the email address this invitation was sent to';
  END IF;

  SELECT * INTO v_workspace
  FROM public.team_workspaces
  WHERE id = v_invite.workspace_id
  FOR UPDATE;
  IF NOT FOUND OR public.effective_paid_tier(v_workspace.owner_id) <> 'team' THEN
    RAISE EXCEPTION 'The Team workspace no longer has an active Team subscription';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.team_workspace_members
    WHERE team_workspace_members.workspace_id = v_invite.workspace_id
      AND team_workspace_members.user_id = p_user_id
  ) THEN
    RAISE EXCEPTION 'This account is already a member of the workspace';
  END IF;

  SELECT count(*) INTO v_member_count
  FROM public.team_workspace_members
  WHERE team_workspace_members.workspace_id = v_invite.workspace_id;
  IF v_member_count >= 5 THEN
    RAISE EXCEPTION 'This Team workspace has reached its 5-user limit';
  END IF;

  INSERT INTO public.team_workspace_members (workspace_id, user_id, role)
  VALUES (v_invite.workspace_id, p_user_id, v_invite.role);
  UPDATE public.team_workspace_invites
  SET accepted_at = now()
  WHERE id = v_invite.id;

  RETURN QUERY SELECT v_workspace.id, v_workspace.name, v_invite.role;
END;
$function$;

REVOKE ALL ON FUNCTION public.create_team_workspace(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.create_team_workspace_invite(uuid, uuid, text, text, text, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.accept_team_workspace_invite(text, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_team_workspace(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.create_team_workspace_invite(uuid, uuid, text, text, text, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.accept_team_workspace_invite(text, uuid, text) TO service_role;

CREATE POLICY "Team members can view their workspaces"
  ON public.team_workspaces FOR SELECT TO authenticated
  USING (public.is_team_workspace_member(id));

CREATE POLICY "Team members can view workspace membership"
  ON public.team_workspace_members FOR SELECT TO authenticated
  USING (public.is_team_workspace_member(workspace_id));

ALTER TABLE public.boards
  ADD COLUMN workspace_id uuid REFERENCES public.team_workspaces(id) ON DELETE SET NULL;

DROP POLICY IF EXISTS "Users can view own boards" ON public.boards;
DROP POLICY IF EXISTS "Users can insert own boards" ON public.boards;
DROP POLICY IF EXISTS "Users can update own boards" ON public.boards;
DROP POLICY IF EXISTS "Users can delete own boards" ON public.boards;

CREATE POLICY "Users and team members can view boards"
  ON public.boards FOR SELECT TO authenticated
  USING (
    (workspace_id IS NULL AND user_id = (SELECT auth.uid()))
    OR (workspace_id IS NOT NULL AND public.is_team_workspace_member(workspace_id))
  );

CREATE POLICY "Users and team editors can create boards"
  ON public.boards FOR INSERT TO authenticated
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND (
      workspace_id IS NULL
      OR public.is_team_workspace_editor(workspace_id)
    )
  );

CREATE POLICY "Users and team editors can update boards"
  ON public.boards FOR UPDATE TO authenticated
  USING (
    (workspace_id IS NULL AND user_id = (SELECT auth.uid()))
    OR (workspace_id IS NOT NULL AND public.is_team_workspace_editor(workspace_id))
  )
  WITH CHECK (
    (workspace_id IS NULL AND user_id = (SELECT auth.uid()))
    OR (workspace_id IS NOT NULL AND public.is_team_workspace_editor(workspace_id))
  );

CREATE POLICY "Users and team editors can delete boards"
  ON public.boards FOR DELETE TO authenticated
  USING (
    (workspace_id IS NULL AND user_id = (SELECT auth.uid()))
    OR (workspace_id IS NOT NULL AND public.is_team_workspace_editor(workspace_id))
  );

CREATE OR REPLACE FUNCTION public.board_attachment_manifest(p_document jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_result jsonb := '[]'::jsonb;
  v_child jsonb;
  v_entry record;
BEGIN
  IF jsonb_typeof(p_document) = 'array' THEN
    FOR v_child IN SELECT value FROM jsonb_array_elements(p_document)
    LOOP
      v_result := v_result || public.board_attachment_manifest(v_child);
    END LOOP;
  ELSIF jsonb_typeof(p_document) = 'object' THEN
    IF COALESCE(p_document->>'attachmentData', '') <> '' THEN
      v_result := v_result || jsonb_build_array(jsonb_build_object(
        'id', p_document->>'id',
        'attachmentData', p_document->>'attachmentData',
        'attachmentPath', p_document->>'attachmentPath',
        'attachmentName', p_document->>'attachmentName'
      ));
    END IF;
    FOR v_entry IN SELECT value FROM jsonb_each(p_document)
    LOOP
      v_result := v_result || public.board_attachment_manifest(v_entry.value);
    END LOOP;
  END IF;
  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.enforce_board_plan_limits()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
  v_plan text := 'free';
  v_plan_user_id uuid;
  v_existing_count bigint;
  v_new_columns integer := 0;
  v_old_attachments jsonb := '[]'::jsonb;
  v_new_attachments jsonb;
  v_parent_workspace_id uuid;
BEGIN
  IF TG_OP = 'UPDATE' AND (
    NEW.user_id IS DISTINCT FROM OLD.user_id
    OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
  ) THEN
    RAISE EXCEPTION 'A board cannot be transferred between accounts or workspaces';
  END IF;

  IF NEW.parent_id IS NOT NULL THEN
    SELECT workspace_id INTO v_parent_workspace_id
    FROM public.boards
    WHERE id = NEW.parent_id
      AND (
        (NEW.workspace_id IS NULL AND user_id = NEW.user_id)
        OR workspace_id = NEW.workspace_id
      );
    IF NOT FOUND THEN
      RAISE EXCEPTION 'A nested board must belong to the same account or workspace as its parent';
    END IF;
  END IF;

  IF NEW.workspace_id IS NULL THEN
    v_plan_user_id := NEW.user_id;
  ELSE
    SELECT owner_id INTO v_plan_user_id
    FROM public.team_workspaces
    WHERE id = NEW.workspace_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Team workspace does not exist';
    END IF;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(COALESCE(NEW.workspace_id, NEW.user_id)::text, 0));

  v_plan := public.effective_paid_tier(v_plan_user_id);
  IF NEW.workspace_id IS NOT NULL AND v_plan <> 'team' THEN
    v_plan := 'free';
  END IF;
  v_plan := COALESCE(v_plan, 'free');

  IF NEW.workspace_id IS NULL AND v_plan = 'free' AND TG_OP = 'INSERT' THEN
    SELECT count(*) INTO v_existing_count
    FROM public.boards
    WHERE user_id = NEW.user_id
      AND workspace_id IS NULL
      AND id <> NEW.id;
    IF v_existing_count + 1 > 3 THEN
      RAISE EXCEPTION 'The Free plan supports up to 3 active boards, including nested boards';
    END IF;
  ELSIF NEW.workspace_id IS NOT NULL AND v_plan <> 'team' AND TG_OP = 'INSERT' THEN
    RAISE EXCEPTION 'A Team subscription is required to add boards to a team workspace';
  END IF;

  SELECT count(*) INTO v_new_columns
  FROM jsonb_array_elements(COALESCE(NEW.payload->'cards', '[]'::jsonb)) AS card(value)
  WHERE card.value->>'type' = 'column';
  IF v_plan <> 'team' AND v_new_columns > 1 THEN
    IF TG_OP = 'INSERT' OR EXISTS (
      SELECT 1
      FROM jsonb_array_elements(COALESCE(NEW.payload->'cards', '[]'::jsonb)) AS new_card(value)
      WHERE new_card.value->>'type' = 'column'
        AND NOT EXISTS (
          SELECT 1
          FROM jsonb_array_elements(COALESCE(OLD.payload->'cards', '[]'::jsonb)) AS old_card(value)
          WHERE old_card.value->>'type' = 'column'
            AND old_card.value->>'id' = new_card.value->>'id'
        )
    ) THEN
      RAISE EXCEPTION 'Multi-column department workflows require a Team subscription';
    END IF;
  END IF;

  v_new_attachments := public.board_attachment_manifest(NEW.payload);
  IF TG_OP = 'UPDATE' THEN
    v_old_attachments := public.board_attachment_manifest(OLD.payload);
  END IF;
  IF v_plan = 'free' AND NOT (v_new_attachments <@ v_old_attachments) THEN
    RAISE EXCEPTION 'File attachments require a Pro or Team subscription';
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.board_attachment_manifest(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.enforce_board_plan_limits() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER boards_enforce_plan_limits
BEFORE INSERT OR UPDATE ON public.boards
FOR EACH ROW
EXECUTE FUNCTION public.enforce_board_plan_limits();

DROP POLICY IF EXISTS "Users can upload their board attachments" ON storage.objects;
CREATE POLICY "Paid users and team editors can upload board attachments"
  ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'board-attachments'
    AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
    AND (storage.foldername(name))[2] IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.boards board
      WHERE board.id::text = (storage.foldername(name))[2]
        AND (
          (
            board.workspace_id IS NULL
            AND board.user_id = (SELECT auth.uid())
            AND (
              public.has_active_personal_tier('pro')
              OR public.has_active_personal_tier('team')
            )
          )
          OR (
            board.workspace_id IS NOT NULL
            AND public.is_team_workspace_editor(board.workspace_id)
            AND public.team_workspace_has_active_team_plan(board.workspace_id)
          )
        )
      )
  );

DROP POLICY IF EXISTS "Users can delete their board attachments" ON storage.objects;
CREATE POLICY "Users and team editors can delete board attachments"
  ON storage.objects FOR DELETE TO authenticated
  USING (
    bucket_id = 'board-attachments'
    AND (
      (storage.foldername(name))[1] = (SELECT auth.uid())::text
      OR (
        (storage.foldername(name))[2] IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM public.boards board
          WHERE board.id::text = (storage.foldername(name))[2]
            AND board.workspace_id IS NOT NULL
            AND public.is_team_workspace_editor(board.workspace_id)
        )
      )
    )
  );
