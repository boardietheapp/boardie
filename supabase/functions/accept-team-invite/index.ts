import { errorResponse, handleOptions, jsonResponse } from '../_shared/http.js';
import { getAuthenticatedUser, createAdminClient } from '../_shared/supabase.js';

const denoRuntime = globalThis as typeof globalThis & {
  Deno: { serve: (handler: (request: Request) => Response | Promise<Response>) => unknown };
};

async function hashToken(token: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

denoRuntime.Deno.serve(async (request: Request) => {
  const options = handleOptions(request);
  if (options) return options;
  if (request.method !== 'POST') return errorResponse('Method not allowed.', 405);

  const { user, error: authError } = await getAuthenticatedUser(request);
  if (!user) return errorResponse(authError || 'Sign in to continue.', 401);

  let token = '';
  try {
    const body = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.token !== 'string') {
      return errorResponse('Invalid Team invitation.', 400);
    }
    token = body.token;
  } catch {
    return errorResponse('Invalid Team invitation.', 400);
  }
  if (!/^[0-9a-f]{64}$/.test(token) || !user.email) {
    return errorResponse('This Team invitation is invalid.', 400);
  }

  try {
    const admin = createAdminClient();
    const { data, error } = await admin.rpc('accept_team_workspace_invite', {
      p_token_hash: await hashToken(token),
      p_user_id: user.id,
      p_user_email: user.email.toLowerCase()
    });
    if (error) return errorResponse(error.message, 409);
    const accepted = Array.isArray(data) ? data[0] : data;
    if (!accepted?.workspace_id) throw new Error('The invitation was accepted but no workspace was returned.');
    return jsonResponse({
      accepted: true,
      workspaceId: accepted.workspace_id,
      workspaceName: accepted.workspace_name,
      role: accepted.member_role
    });
  } catch (error) {
    console.error('Could not accept Team invitation:', error);
    const message = error instanceof Error ? error.message : 'Could not accept the Team invitation.';
    return errorResponse(message, 500);
  }
});
