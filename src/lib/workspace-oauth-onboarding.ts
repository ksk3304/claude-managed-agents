import {
  bootstrapUser,
  recordOAuthAudit,
  type WorkspaceOAuthDeps,
} from './workspace-oauth';
import { assertBridgeEgressAllowed } from './egress-guard';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const STATE_PREFIX = 'oauth:onboarding:state';
const STATE_TTL_SECONDS = 10 * 60;
const CALLER_SESSION_ID = 'workspace-oauth-onboarding';

export const DEFAULT_WORKSPACE_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/drive.metadata.readonly',
  'https://www.googleapis.com/auth/spreadsheets.readonly',
  'https://www.googleapis.com/auth/documents.readonly',
];

export interface WorkspaceOAuthOnboardingEnv {
  MAKOTO_KV: KVNamespace;
  DB: D1Database;
  OAUTH_VAULT_KEY?: string;
  OAUTH_CLIENT_ID?: string;
  OAUTH_CLIENT_SECRET?: string;
  WORKSPACE_OAUTH_ONBOARDING_TOKEN?: string;
  WORKSPACE_OAUTH_REDIRECT_URI?: string;
  WORKSPACE_OAUTH_SCOPES?: string;
}

export interface WorkspaceOAuthOnboardingOptions {
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  randomBytes?: (length: number) => Uint8Array;
}

interface OAuthState {
  user_slug: string;
  email?: string;
  agent_id?: string;
  return_to?: string;
  created_at_ms: number;
  expires_at_ms: number;
}

interface GoogleTokenResponse {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
}

export async function handleWorkspaceOAuthOnboarding(
  request: Request,
  env: WorkspaceOAuthOnboardingEnv,
  options: WorkspaceOAuthOnboardingOptions = {},
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/oauth/workspace/start' && request.method === 'GET') {
    return startWorkspaceOAuth(request, env, options);
  }
  if (url.pathname === '/oauth/workspace/callback' && request.method === 'GET') {
    return completeWorkspaceOAuth(request, env, options);
  }
  return new Response('not found', { status: 404 });
}

export async function startWorkspaceOAuth(
  request: Request,
  env: WorkspaceOAuthOnboardingEnv,
  options: WorkspaceOAuthOnboardingOptions = {},
): Promise<Response> {
  const auth = requireOnboardingAuth(request, env);
  if (auth) return auth;
  const missing = missingOAuthEnv(env);
  if (missing.length > 0) {
    return json({ error: 'oauth_misconfigured', missing }, 500);
  }

  const url = new URL(request.url);
  const userSlug = parseUserSlug(url.searchParams.get('user_slug'));
  if (!userSlug) return json({ error: 'invalid_user_slug' }, 400);
  const email = normalizeOptional(url.searchParams.get('email'));
  const agentId = normalizeOptional(url.searchParams.get('agent_id'));
  const returnTo = normalizeReturnTo(url.searchParams.get('return_to'));
  const redirectUri = resolveRedirectUri(request, env);
  const now = options.nowMs?.() ?? Date.now();
  const stateId = base64Url(options.randomBytes?.(32) ?? crypto.getRandomValues(new Uint8Array(32)));
  const state: OAuthState = {
    user_slug: userSlug,
    ...(email ? { email } : {}),
    ...(agentId ? { agent_id: agentId } : {}),
    ...(returnTo ? { return_to: returnTo } : {}),
    created_at_ms: now,
    expires_at_ms: now + STATE_TTL_SECONDS * 1000,
  };
  await env.MAKOTO_KV.put(stateKey(stateId), JSON.stringify(state), {
    expirationTtl: STATE_TTL_SECONDS,
  });

  const authUrl = new URL(GOOGLE_AUTH_URL);
  authUrl.searchParams.set('client_id', env.OAUTH_CLIENT_ID!);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', resolveScopes(env).join(' '));
  authUrl.searchParams.set('state', stateId);
  authUrl.searchParams.set('access_type', 'offline');
  authUrl.searchParams.set('include_granted_scopes', 'true');
  authUrl.searchParams.set('prompt', 'consent');
  if (email) authUrl.searchParams.set('login_hint', email);

  return Response.redirect(authUrl.toString(), 302);
}

export async function completeWorkspaceOAuth(
  request: Request,
  env: WorkspaceOAuthOnboardingEnv,
  options: WorkspaceOAuthOnboardingOptions = {},
): Promise<Response> {
  if (!isOnboardingEnabled(env)) return new Response('not found', { status: 404 });
  const missing = missingOAuthEnv(env);
  if (missing.length > 0) {
    return json({ error: 'oauth_misconfigured', missing }, 500);
  }

  const url = new URL(request.url);
  const stateId = url.searchParams.get('state');
  if (!stateId || !isStateId(stateId)) {
    return json({ error: 'invalid_state' }, 400);
  }
  const rawState = await env.MAKOTO_KV.get(stateKey(stateId));
  if (!rawState) {
    return json({ error: 'state_not_found_or_expired' }, 400);
  }
  await env.MAKOTO_KV.delete(stateKey(stateId));
  let state: OAuthState;
  try {
    state = parseState(rawState);
  } catch {
    return json({ error: 'invalid_state_payload' }, 400);
  }
  const now = options.nowMs?.() ?? Date.now();
  if (state.expires_at_ms < now) {
    await auditBootstrapFailure(env, state, 'state_expired');
    return json({ error: 'state_not_found_or_expired' }, 400);
  }

  const googleError = url.searchParams.get('error');
  if (googleError) {
    await auditBootstrapFailure(env, state, `google_error:${googleError}`);
    return json({ error: 'google_oauth_denied' }, 400);
  }

  const code = url.searchParams.get('code');
  if (!code) {
    await auditBootstrapFailure(env, state, 'missing_code');
    return json({ error: 'missing_code' }, 400);
  }

  let token: GoogleTokenResponse;
  try {
    token = await exchangeAuthorizationCode(request, env, code, options.fetchImpl);
  } catch (err) {
    await auditBootstrapFailure(env, state, `code_exchange:${errorMessage(err)}`);
    return json({ error: 'code_exchange_failed' }, 502);
  }
  if (!token.refresh_token) {
    await auditBootstrapFailure(env, state, 'missing_refresh_token');
    return json({ error: 'missing_refresh_token' }, 400);
  }

  await bootstrapUser(
    oauthDeps(env, options.fetchImpl),
    state.user_slug,
    token.refresh_token,
    {
      callerSessionId: CALLER_SESSION_ID,
      notes: bootstrapNotes(state, token.scope),
    },
  );

  return htmlSuccess(state);
}

async function exchangeAuthorizationCode(
  request: Request,
  env: WorkspaceOAuthOnboardingEnv,
  code: string,
  fetchImpl: typeof fetch = fetch,
): Promise<GoogleTokenResponse> {
  const redirectUri = resolveRedirectUri(request, env);
  const params = new URLSearchParams({
    code,
    client_id: env.OAUTH_CLIENT_ID!,
    client_secret: env.OAUTH_CLIENT_SECRET!,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  });
  assertBridgeEgressAllowed(GOOGLE_TOKEN_URL, 'workspace-oauth-onboarding:code_exchange');
  const resp = await fetchImpl(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });
  const body = (await resp.json().catch(() => ({}))) as GoogleTokenResponse;
  if (!resp.ok) {
    const error = body.error ?? `status_${resp.status}`;
    throw new Error(`Google OAuth code exchange failed: ${error}`);
  }
  return body;
}

function requireOnboardingAuth(
  request: Request,
  env: WorkspaceOAuthOnboardingEnv,
): Response | null {
  const expected = env.WORKSPACE_OAUTH_ONBOARDING_TOKEN ?? '';
  if (expected.length === 0) return new Response('not found', { status: 404 });
  const url = new URL(request.url);
  const token = bearerToken(request) ?? url.searchParams.get('token') ?? '';
  if (token !== expected) return new Response('not found', { status: 404 });
  return null;
}

function isOnboardingEnabled(env: WorkspaceOAuthOnboardingEnv): boolean {
  return (env.WORKSPACE_OAUTH_ONBOARDING_TOKEN ?? '').length > 0;
}

function missingOAuthEnv(env: WorkspaceOAuthOnboardingEnv): string[] {
  const missing: string[] = [];
  if (!env.OAUTH_VAULT_KEY) missing.push('OAUTH_VAULT_KEY');
  if (!env.OAUTH_CLIENT_ID) missing.push('OAUTH_CLIENT_ID');
  if (!env.OAUTH_CLIENT_SECRET) missing.push('OAUTH_CLIENT_SECRET');
  if (!env.WORKSPACE_OAUTH_REDIRECT_URI) missing.push('WORKSPACE_OAUTH_REDIRECT_URI');
  return missing;
}

function oauthDeps(
  env: WorkspaceOAuthOnboardingEnv,
  fetchImpl?: typeof fetch,
): WorkspaceOAuthDeps {
  return {
    db: env.DB,
    kv: env.MAKOTO_KV,
    vaultKeyB64: env.OAUTH_VAULT_KEY!,
    clientId: env.OAUTH_CLIENT_ID!,
    clientSecret: env.OAUTH_CLIENT_SECRET!,
    ...(fetchImpl ? { fetchImpl } : {}),
  };
}

async function auditBootstrapFailure(
  env: WorkspaceOAuthOnboardingEnv,
  state: OAuthState,
  outcome: string,
): Promise<void> {
  await recordOAuthAudit(env.DB, {
    timestamp_ms: Date.now(),
    user_slug: state.user_slug,
    caller_session_id: CALLER_SESSION_ID,
    action: 'bootstrap',
    outcome: `fail:${outcome}`,
    notes: bootstrapNotes(state),
  });
}

function bootstrapNotes(state: OAuthState, scope?: string): string {
  return JSON.stringify({
    source: 'workspace-oauth-onboarding',
    ...(state.email ? { email: state.email } : {}),
    ...(state.agent_id ? { agent_id: state.agent_id } : {}),
    ...(scope ? { scope } : {}),
  });
}

function resolveRedirectUri(request: Request, env: WorkspaceOAuthOnboardingEnv): string {
  const configured = normalizeOptional(env.WORKSPACE_OAUTH_REDIRECT_URI ?? null);
  if (configured) return configured;
  const url = new URL(request.url);
  url.pathname = '/oauth/workspace/callback';
  url.search = '';
  url.hash = '';
  return url.toString();
}

function resolveScopes(env: WorkspaceOAuthOnboardingEnv): string[] {
  const raw = normalizeOptional(env.WORKSPACE_OAUTH_SCOPES ?? null);
  if (!raw) return DEFAULT_WORKSPACE_OAUTH_SCOPES;
  return raw
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function parseUserSlug(raw: string | null): string | null {
  const userSlug = normalizeOptional(raw);
  if (!userSlug || !/^[a-z0-9_-]{1,64}$/.test(userSlug)) {
    return null;
  }
  return userSlug;
}

function parseState(raw: string): OAuthState {
  const parsed = JSON.parse(raw) as OAuthState;
  const userSlug = parseUserSlug(parsed.user_slug);
  if (!userSlug) {
    throw new Error('invalid user_slug in state');
  }
  if (typeof parsed.created_at_ms !== 'number' || typeof parsed.expires_at_ms !== 'number') {
    throw new Error('invalid_state_payload');
  }
  return { ...parsed, user_slug: userSlug };
}

function normalizeOptional(raw: string | null): string | null {
  const v = raw?.trim();
  return v ? v : null;
}

function normalizeReturnTo(raw: string | null): string | null {
  const v = normalizeOptional(raw);
  if (!v) return null;
  try {
    const url = new URL(v);
    if (url.protocol !== 'https:') return null;
    return url.toString();
  } catch {
    return null;
  }
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get('authorization') ?? '';
  const m = /^Bearer\s+(.+)$/i.exec(header);
  return m?.[1]?.trim() ?? null;
}

function stateKey(stateId: string): string {
  return `${STATE_PREFIX}:${stateId}`;
}

function isStateId(stateId: string): boolean {
  return /^[A-Za-z0-9_-]{20,96}$/.test(stateId);
}

function base64Url(bytes: Uint8Array): string {
  let raw = '';
  for (let i = 0; i < bytes.length; i++) raw += String.fromCharCode(bytes[i]!);
  return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function htmlSuccess(state: OAuthState): Response {
  const returnTo = state.return_to
    ? `<p><a href="${escapeHtml(state.return_to)}">Return</a></p>`
    : '';
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>OAuth saved</title>` +
      `<h1>Google OAuth saved</h1>` +
      `<p>Workspace OAuth is now stored for <code>${escapeHtml(state.user_slug)}</code>.</p>` +
      returnTo,
    {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    },
  );
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
