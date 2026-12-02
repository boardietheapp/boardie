import { errorResponse, handleOptions, jsonResponse } from '../_shared/http.js';
import { getAuthenticatedUser, createAdminClient } from '../_shared/supabase.js';

const denoRuntime = globalThis as typeof globalThis & {
  Deno: { serve: (handler: (request: Request) => Response | Promise<Response>) => unknown };
};

type JsonRecord = Record<string, unknown>;

function isUuid(value: unknown): value is string {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function validText(value: unknown, maxLength: number) {
  return typeof value === 'string' && value.trim().length <= maxLength ? value.trim() : null;
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function hashToken(token: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function getActiveTeamPlan(admin: ReturnType<typeof createAdminClient>, userId: string) {
  const { data, error } = await admin.from('entitlements')
    .select('id, tier_key, status, expires_at, granted_at')
    .eq('user_id', userId)
    .in('tier_key', ['pro', 'team'])
    .order('granted_at', { ascending: false, nullsFirst: false })
    .order('id', { ascending: false })
    .limit(1);
  if (error) throw new Error(`Could not check the Team subscription: ${error.message}`);
  const entitlement = data?.[0];
  const isActiveTeam = entitlement?.tier_key === 'team'
    && entitlement.status === 'active'
    && (!entitlement.expires_at || Date.parse(entitlement.expires_at) > Date.now());
  return {
    isActive: isActiveTeam,
    expiresAt: isActiveTeam ? entitlement.expires_at : null
  };
}

async function hasActiveTeamPlan(admin: ReturnType<typeof createAdminClient>, userId: string) {
  return (await getActiveTeamPlan(admin, userId)).isActive;
}

async function requireWorkspaceOwner(
  admin: ReturnType<typeof createAdminClient>,
  workspaceId: string,
  ownerId: string,
  requireActivePlan: boolean
) {
  const { data: workspace, error } = await admin.from('team_workspaces')
    .select('id, owner_id')
    .eq('id', workspaceId)
    .maybeSingle();
  if (error) throw new Error(`Could not load the Team workspace: ${error.message}`);
  if (!workspace || workspace.owner_id !== ownerId) {
    return { response: errorResponse('Team workspace not found for this account.', 404), workspace: null };
  }
  if (requireActivePlan && !(await hasActiveTeamPlan(admin, ownerId))) {
    return { response: errorResponse('An active Team subscription is required for this action.', 403), workspace: null };
  }
  return { response: null, workspace };
}

denoRuntime.Deno.serve(async (request: Request) => {
  const options = handleOptions(request);
  if (options) return options;
  if (request.method !== 'POST') return errorResponse('Method not allowed.', 405);

  const { user, error: authError } = await getAuthenticatedUser(request);
  if (!user) return errorResponse(authError || 'Sign in to continue.', 401);

  let body: JsonRecord;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return errorResponse('Invalid Team workspace request.', 400);
    }
    body = parsed as JsonRecord;
  } catch {
    return errorResponse('Invalid Team workspace request.', 400);
  }

  const admin = createAdminClient();
  const actorId = user.id;
  const action = body.action;

  try {
    if (action === 'list') {
      const { data: memberships, error: memberError } = await admin.from('team_workspace_members')
        .select('workspace_id, role')
        .eq('user_id', actorId);
      if (memberError) throw new Error(`Could not load Team memberships: ${memberError.message}`);
      const workspaceIds = (memberships || []).map((member) => member.workspace_id);
      if (!workspaceIds.length) return jsonResponse({ workspaces: [] });

      const { data: workspaces, error: workspaceError } = await admin.from('team_workspaces')
        .select('id, owner_id, name, billing_name, billing_email, billing_address, tax_identifier')
        .in('id', workspaceIds)
        .order('created_at');
      if (workspaceError) throw new Error(`Could not load Team workspaces: ${workspaceError.message}`);

      const memberRows = await Promise.all(workspaceIds.map(async (workspaceId) => {
        const { data, error } = await admin.from('team_workspace_members')
          .select('user_id, role, joined_at')
          .eq('workspace_id', workspaceId)
          .order('joined_at');
        if (error) throw new Error(`Could not load workspace members: ${error.message}`);
        const members = await Promise.all((data || []).map(async (member) => {
          const { data: authData, error: authError } = await admin.auth.admin.getUserById(member.user_id);
          if (authError) throw new Error(`Could not load workspace member details: ${authError.message}`);
          return {
            ...member,
            email: authData.user?.email || ''
          };
        }));
        return [workspaceId, members] as const;
      }));

      const inviteRows = await Promise.all(workspaceIds.map(async (workspaceId) => {
        const { data, error } = await admin.from('team_workspace_invites')
          .select('id, email, role, created_at, expires_at')
          .eq('workspace_id', workspaceId)
          .is('accepted_at', null)
          .gt('expires_at', new Date().toISOString())
          .order('created_at', { ascending: false });
        if (error) throw new Error(`Could not load workspace invitations: ${error.message}`);
        return [workspaceId, data || []] as const;
      }));

      const membershipsByWorkspace = new Map((memberships || []).map((row) => [row.workspace_id, row.role]));
      const membersByWorkspace = new Map(memberRows);
      const invitesByWorkspace = new Map(inviteRows);
      const result = await Promise.all((workspaces || []).map(async (workspace) => {
        const isOwner = workspace.owner_id === actorId;
        const activeTeamPlan = await getActiveTeamPlan(admin, workspace.owner_id);
        const { billing_name, billing_email, billing_address, tax_identifier, ...workspaceDetails } = workspace;
        return {
          ...workspaceDetails,
          ...(isOwner ? { billing_name, billing_email, billing_address, tax_identifier } : {}),
          role: membershipsByWorkspace.get(workspace.id) || 'viewer',
          members: membersByWorkspace.get(workspace.id) || [],
          invites: isOwner ? (invitesByWorkspace.get(workspace.id) || []) : [],
          isOwner,
          hasActiveTeamPlan: activeTeamPlan.isActive,
          teamPlanExpiresAt: activeTeamPlan.expiresAt,
          canManage: isOwner && activeTeamPlan.isActive
        };
      }));
      return jsonResponse({ workspaces: result });
    }

    if (action === 'create_workspace') {
      const name = validText(body.name, 120);
      if (!name) return errorResponse('Provide a workspace name up to 120 characters.', 400);
      if (!(await hasActiveTeamPlan(admin, actorId))) {
        return errorResponse('An active Team subscription is required to create a workspace.', 403);
      }
      const { data, error } = await admin.rpc('create_team_workspace', {
        p_owner_id: actorId,
        p_name: name
      });
      if (error) throw new Error(`Could not create the Team workspace: ${error.message}`);
      return jsonResponse({ action, workspaceId: data });
    }

    const workspaceId = body.workspaceId;
    if (!isUuid(workspaceId)) return errorResponse('A valid Team workspace is required.', 400);

    if (action === 'update_billing_details') {
      const ownerCheck = await requireWorkspaceOwner(admin, workspaceId, actorId, false);
      if (ownerCheck.response) return ownerCheck.response;
      const billingName = validText(body.billingName, 160);
      const billingEmail = validText(body.billingEmail, 254);
      const billingAddress = validText(body.billingAddress, 1000);
      const taxIdentifier = validText(body.taxIdentifier, 100);
      if (billingName === null || billingEmail === null || billingAddress === null || taxIdentifier === null) {
        return errorResponse('One or more billing fields exceed their allowed length.', 400);
      }
      if (billingEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(billingEmail)) {
        return errorResponse('Enter a valid billing email address.', 400);
      }
      const { error } = await admin.from('team_workspaces').update({
        billing_name: billingName,
        billing_email: billingEmail,
        billing_address: billingAddress,
        tax_identifier: taxIdentifier,
        updated_at: new Date().toISOString()
      }).eq('id', workspaceId).eq('owner_id', actorId);
      if (error) throw new Error(`Could not save Team billing details: ${error.message}`);
      return jsonResponse({ action });
    }

    if (action === 'invite_member') {
      const ownerCheck = await requireWorkspaceOwner(admin, workspaceId, actorId, true);
      if (ownerCheck.response) return ownerCheck.response;
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      const role = body.role;
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return errorResponse('Enter a valid member email address.', 400);
      }
      if (role !== 'editor' && role !== 'viewer') {
        return errorResponse('Choose Editor or Viewer access.', 400);
      }

      const token = randomToken();
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
      const { data: inviteId, error } = await admin.rpc('create_team_workspace_invite', {
        p_workspace_id: workspaceId,
        p_owner_id: actorId,
        p_email: email,
        p_role: role,
        p_token_hash: await hashToken(token),
        p_expires_at: expiresAt
      });
      if (error) return errorResponse(error.message, 409);
      return jsonResponse({ action, inviteId, inviteToken: token, expiresAt });
    }

    if (action === 'change_member_role') {
      const ownerCheck = await requireWorkspaceOwner(admin, workspaceId, actorId, true);
      if (ownerCheck.response) return ownerCheck.response;
      if (!isUuid(body.memberUserId) || (body.role !== 'editor' && body.role !== 'viewer')) {
        return errorResponse('Choose a valid member and role.', 400);
      }
      const { data, error } = await admin.from('team_workspace_members').update({ role: body.role })
        .eq('workspace_id', workspaceId)
        .eq('user_id', body.memberUserId)
        .neq('role', 'owner')
        .select('user_id')
        .maybeSingle();
      if (error) throw new Error(`Could not update the Team member role: ${error.message}`);
      if (!data) return errorResponse('The workspace owner cannot be changed as a member.', 409);
      return jsonResponse({ action });
    }

    if (action === 'remove_member') {
      const ownerCheck = await requireWorkspaceOwner(admin, workspaceId, actorId, true);
      if (ownerCheck.response) return ownerCheck.response;
      if (!isUuid(body.memberUserId)) return errorResponse('Choose a valid member.', 400);
      const { data, error } = await admin.from('team_workspace_members').delete()
        .eq('workspace_id', workspaceId)
        .eq('user_id', body.memberUserId)
        .neq('role', 'owner')
        .select('user_id')
        .maybeSingle();
      if (error) throw new Error(`Could not remove the Team member: ${error.message}`);
      if (!data) return errorResponse('The workspace owner cannot be removed.', 409);
      return jsonResponse({ action });
    }

    if (action === 'revoke_invite') {
      const ownerCheck = await requireWorkspaceOwner(admin, workspaceId, actorId, true);
      if (ownerCheck.response) return ownerCheck.response;
      if (!isUuid(body.inviteId)) return errorResponse('Choose a valid invitation.', 400);
      const { data, error } = await admin.from('team_workspace_invites').delete()
        .eq('id', body.inviteId)
        .eq('workspace_id', workspaceId)
        .is('accepted_at', null)
        .select('id')
        .maybeSingle();
      if (error) throw new Error(`Could not revoke the Team invitation: ${error.message}`);
      if (!data) return errorResponse('The pending invitation could not be found.', 404);
      return jsonResponse({ action });
    }

    return errorResponse('Unknown Team workspace action.', 400);
  } catch (error) {
    console.error('Team workspace action failed:', error);
    const message = error instanceof Error ? error.message : 'Could not complete the Team workspace action.';
    return errorResponse(message, 500);
  }
});
