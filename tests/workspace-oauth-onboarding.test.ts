import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WORKSPACE_OAUTH_SCOPES,
  handleWorkspaceOAuthOnboarding,
} from '../src/lib/workspace-oauth-onboarding';
import {
  makeFetchMock,
  makeKv,
  makeMakotoDb,
  TEST_VAULT_KEY_B64,
} from './makoto-helpers';

type OnboardingEnv = Parameters<typeof handleWorkspaceOAuthOnboarding>[1];
type TestEnv = OnboardingEnv & {
  MAKOTO_KV: ReturnType<typeof makeKv>;
  DB: ReturnType<typeof makeMakotoDb>;
};

function makeEnv(overrides: Partial<OnboardingEnv> = {}): TestEnv {
  return {
    MAKOTO_KV: makeKv(),
    DB: makeMakotoDb(),
    OAUTH_VAULT_KEY: TEST_VAULT_KEY_B64,
    OAUTH_CLIENT_ID: 'client-id.apps.googleusercontent.com',
    OAUTH_CLIENT_SECRET: 'client-secret',
    WORKSPACE_OAUTH_ONBOARDING_TOKEN: 'operator-token',
    WORKSPACE_OAUTH_REDIRECT_URI: 'https://worker.test/oauth/workspace/callback',
    ...overrides,
  } as TestEnv;
}

const deterministicRandom = () => new Uint8Array(32).fill(7);

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function start(env: TestEnv): Promise<Response> {
  return handleWorkspaceOAuthOnboarding(
    new Request(
      'https://worker.test/oauth/workspace/start?user_slug=makoto-kun-stg&email=takei@example.com&agent_id=agent_01QBvbevNVtZpWdjU6RLCjco',
      { headers: { authorization: 'Bearer operator-token' } },
    ),
    env,
    {
      nowMs: () => 1_700_000_000_000,
      randomBytes: deterministicRandom,
    },
  );
}

describe('Workspace OAuth onboarding', () => {
  it('hides the route when the onboarding token is unset', async () => {
    const env = makeEnv({ WORKSPACE_OAUTH_ONBOARDING_TOKEN: undefined });
    const startRes = await handleWorkspaceOAuthOnboarding(
      new Request('https://worker.test/oauth/workspace/start?user_slug=alice'),
      env,
    );
    expect(startRes.status).toBe(404);

    const callbackRes = await handleWorkspaceOAuthOnboarding(
      new Request('https://worker.test/oauth/workspace/callback?state=abcdefghijklmnopqrstuvwxyz&code=callback-code'),
      env,
    );
    expect(callbackRes.status).toBe(404);
  });

  it('fails closed when the redirect URI is not configured', async () => {
    const env = makeEnv({ WORKSPACE_OAUTH_REDIRECT_URI: undefined });
    const res = await handleWorkspaceOAuthOnboarding(
      new Request('https://worker.test/oauth/workspace/start?user_slug=alice', {
        headers: { authorization: 'Bearer operator-token' },
      }),
      env,
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: 'oauth_misconfigured',
      missing: ['WORKSPACE_OAUTH_REDIRECT_URI'],
    });
  });

  it('redirects to Google with offline incremental consent and stores one-time state', async () => {
    const env = makeEnv();
    const res = await start(env);
    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toBeTruthy();
    const authUrl = new URL(location!);
    expect(authUrl.origin + authUrl.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(authUrl.searchParams.get('client_id')).toBe('client-id.apps.googleusercontent.com');
    expect(authUrl.searchParams.get('redirect_uri')).toBe('https://worker.test/oauth/workspace/callback');
    expect(authUrl.searchParams.get('response_type')).toBe('code');
    expect(authUrl.searchParams.get('access_type')).toBe('offline');
    expect(authUrl.searchParams.get('include_granted_scopes')).toBe('true');
    expect(authUrl.searchParams.get('prompt')).toBe('consent');
    expect(authUrl.searchParams.get('login_hint')).toBe('takei@example.com');
    const scopes = authUrl.searchParams.get('scope')?.split(' ') ?? [];
    expect(scopes).toEqual(DEFAULT_WORKSPACE_OAUTH_SCOPES);

    const state = authUrl.searchParams.get('state');
    expect(state).toMatch(/^[A-Za-z0-9_-]+$/);
    const raw = await env.MAKOTO_KV.get(`oauth:onboarding:state:${state}`);
    expect(raw).toContain('makoto-kun-stg');
    expect(raw).toContain('agent_01QBvbevNVtZpWdjU6RLCjco');
  });

  it('exchanges the callback code and stores only the refresh token in the vault', async () => {
    const env = makeEnv();
    const started = await start(env);
    const state = new URL(started.headers.get('location')!).searchParams.get('state')!;
    const fetchMock = makeFetchMock((url, init) => {
      expect(url).toBe('https://oauth2.googleapis.com/token');
      const params = new URLSearchParams(String(init.body));
      expect(params.get('grant_type')).toBe('authorization_code');
      expect(params.get('code')).toBe('callback-code');
      expect(params.get('redirect_uri')).toBe('https://worker.test/oauth/workspace/callback');
      return jsonResponse(200, {
        access_token: 'access-token-not-persisted',
        expires_in: 3600,
        refresh_token: 'refresh-token-to-vault',
        scope: DEFAULT_WORKSPACE_OAUTH_SCOPES.join(' '),
      });
    });

    const res = await handleWorkspaceOAuthOnboarding(
      new Request(`https://worker.test/oauth/workspace/callback?state=${state}&code=callback-code`),
      env,
      { fetchImpl: fetchMock, nowMs: () => 1_700_000_000_100 },
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Google OAuth saved');
    expect(html).not.toContain('refresh-token-to-vault');
    expect(await env.MAKOTO_KV.get(`oauth:onboarding:state:${state}`)).toBeNull();
    expect(await env.MAKOTO_KV.get('vault:oauth:makoto-kun-stg:refresh_token')).not.toBeNull();
    expect(env.DB._tables.oauth_audit.at(-1)).toMatchObject({
      user_slug: 'makoto-kun-stg',
      action: 'bootstrap',
      outcome: 'success',
    });
  });

  it('fails closed when Google returns no refresh token', async () => {
    const env = makeEnv();
    const started = await start(env);
    const state = new URL(started.headers.get('location')!).searchParams.get('state')!;
    const fetchMock = makeFetchMock(() =>
      jsonResponse(200, { access_token: 'access-token', expires_in: 3600 }),
    );

    const res = await handleWorkspaceOAuthOnboarding(
      new Request(`https://worker.test/oauth/workspace/callback?state=${state}&code=callback-code`),
      env,
      { fetchImpl: fetchMock, nowMs: () => 1_700_000_000_100 },
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'missing_refresh_token' });
    expect(await env.MAKOTO_KV.get('vault:oauth:makoto-kun-stg:refresh_token')).toBeNull();
    expect(env.DB._tables.oauth_audit.at(-1)).toMatchObject({
      user_slug: 'makoto-kun-stg',
      action: 'bootstrap',
      outcome: 'fail:missing_refresh_token',
    });
  });

  it('rejects a wrong operator token without revealing the route', async () => {
    const env = makeEnv();
    const res = await handleWorkspaceOAuthOnboarding(
      new Request('https://worker.test/oauth/workspace/start?user_slug=makoto-kun-stg&token=wrong'),
      env,
    );
    expect(res.status).toBe(404);
  });
});
