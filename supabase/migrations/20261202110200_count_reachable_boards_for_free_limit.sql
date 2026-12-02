CREATE OR REPLACE FUNCTION public.board_payload_child_ids(p_payload jsonb)
RETURNS TABLE(board_id text)
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $function$
  WITH RECURSIVE card_nodes(value) AS (
    SELECT card.value
    FROM jsonb_array_elements(
      CASE
        WHEN jsonb_typeof(p_payload->'cards') = 'array' THEN p_payload->'cards'
        ELSE '[]'::jsonb
      END
    ) AS card(value)
    UNION ALL
    SELECT child.value
    FROM card_nodes parent
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE
        WHEN jsonb_typeof(parent.value->'cards') = 'array' THEN parent.value->'cards'
        ELSE '[]'::jsonb
      END
    ) AS child(value)
  )
  SELECT reference.value->>'id'
  FROM jsonb_array_elements(
    CASE
      WHEN jsonb_typeof(p_payload->'subBoards') = 'array' THEN p_payload->'subBoards'
      ELSE '[]'::jsonb
    END
  ) AS reference(value)
  WHERE jsonb_typeof(reference.value->'id') = 'string'

  UNION

  SELECT card.value->>'subId'
  FROM card_nodes card
  WHERE card.value->>'kind' = 'subboard'
    AND jsonb_typeof(card.value->'subId') = 'string';
$function$;

CREATE OR REPLACE FUNCTION public.count_active_personal_boards(p_user_id uuid)
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
  WITH RECURSIVE active_boards(id) AS (
    SELECT board.id
    FROM public.boards board
    WHERE board.user_id = p_user_id
      AND board.workspace_id IS NULL
      AND board.parent_id IS NULL

    UNION

    SELECT child.id
    FROM active_boards active
    JOIN public.boards parent ON parent.id = active.id
    CROSS JOIN LATERAL public.board_payload_child_ids(parent.payload) reference
    JOIN public.boards child
      ON child.id::text = reference.board_id
      AND child.parent_id = parent.id
    WHERE child.user_id = p_user_id
      AND child.workspace_id IS NULL
  )
  SELECT count(*)::bigint
  FROM active_boards;
$function$;

REVOKE ALL ON FUNCTION public.board_payload_child_ids(jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.count_active_personal_boards(uuid) FROM PUBLIC, anon, authenticated;
ALTER TABLE public.boards REPLICA IDENTITY FULL;

DO $publication$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'boards'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.boards;
  END IF;
END;
$publication$;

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
    v_existing_count := public.count_active_personal_boards(NEW.user_id);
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
