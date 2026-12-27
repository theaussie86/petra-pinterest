import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import type {
  Authenticate,
  FetchedImage,
  McpHandlerDeps,
  McpUserContext,
} from './context'
import type { FeatureKey } from '@/lib/features'
import { protectedResourceMetadata, supabaseAuthIssuer } from './metadata'
import { createBoardLister } from './boards-server'
import { reconcilePublishJobs } from '@/lib/server/publish-sync'
import { readAiMetadataEnabled } from '@/lib/ai-metadata-setting'
import {
  createTenantContextCache,
  type CachedTenantContext,
  type TenantContextCache,
  type TenantContextLoad,
} from './tenant-context-cache'

/**
 * Shared across requests on one Vercel instance so repeat MCP calls from the
 * same user skip the `profiles`/`tenant_features`/`tenant_settings` reads for up
 * to 60s (#154). The token is still verified on every call; only the tenant
 * context is cached, never the RLS client.
 */
const tenantContextCache = createTenantContextCache()

/** Builds the per-request RLS-scoped Supabase client from the caller's token. */
type SupabaseClientFactory = (token: string) => SupabaseClient

function defaultClientFactory(token: string): SupabaseClient {
  return createClient(
    process.env.SUPABASE_URL!,
    process.env.SUPABASE_PUBLISHABLE_KEY!,
    {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    },
  )
}

/** Test seam for {@link createSupabaseAuthenticate}. */
export interface SupabaseAuthenticateOptions {
  cache?: TenantContextCache
  createSupabaseClient?: SupabaseClientFactory
}

/**
 * Reads `profiles`, `tenant_features` and the AI-metadata setting through the
 * RLS-scoped client and resolves the cacheable tenant context. Only a complete,
 * error-free read is `cacheable`: a missing profile, empty `tenant_id`, a failed
 * feature read, or a failed settings read (whose "AI on" fallback applies to
 * this call only) all keep the result out of the cache (ADR-0009).
 */
async function loadTenantContext(
  supabase: SupabaseClient,
  userId: string,
  email: string,
): Promise<TenantContextLoad> {
  let settingsReadFailed = false
  const [profileResult, featureResult, aiMetadataEnabled] = await Promise.all([
    supabase
      .from('profiles')
      .select('tenant_id, display_name')
      .eq('id', userId)
      .single(),
    supabase.from('tenant_features').select('feature'),
    // Account setting (ADR-0009). A failed read only affects which tools are
    // listed; enqueue_generate_metadata still refuses when the setting is off.
    readAiMetadataEnabled(supabase).catch((err) => {
      console.warn('[mcp] could not read tenant settings, assuming AI metadata on', err)
      settingsReadFailed = true
      return true
    }),
  ])

  const profile = profileResult.data as
    | { tenant_id?: string | null; display_name?: string | null }
    | null
  const featureRows = featureResult.data as { feature: string }[] | null

  const cacheable =
    !settingsReadFailed &&
    !profileResult.error &&
    !!profile?.tenant_id &&
    !featureResult.error

  const context: CachedTenantContext = {
    tenantId: profile?.tenant_id ?? '',
    displayName: profile?.display_name ?? email.split('@')[0] ?? 'User',
    features: (featureRows ?? []).map((row) => row.feature as FeatureKey),
    aiMetadataEnabled,
  }
  return { context, cacheable }
}

/**
 * Production {@link Authenticate}: verify a Bearer token against Supabase and
 * build the user context. Uses the publishable key with the caller's token in
 * the Authorization header, so every subsequent query runs under RLS as that
 * user — never the service role (ADR-0006).
 *
 * The token is verified with `getClaims(token)` (local verification when asymmetric
 * signing keys are enabled, otherwise a network call to Auth) on every call. The
 * profile, tenant features and AI-metadata setting are then read through the same
 * RLS-scoped client, but cached per user for 60s so most tool calls make no auth
 * DB reads at all (#154).
 */
export function createSupabaseAuthenticate(
  options: SupabaseAuthenticateOptions = {},
): Authenticate {
  const cache = options.cache ?? tenantContextCache
  const makeClient = options.createSupabaseClient ?? defaultClientFactory

  return async (token: string): Promise<McpUserContext | null> => {
    const supabase = makeClient(token)

    const { data, error } = await supabase.auth.getClaims(token)
    if (error || !data?.claims) {
      // Without this a rejected token is an anonymous 401 in the logs.
      // Only non-secret claims are logged, never the token itself.
      console.warn('[mcp] token rejected', {
        error: error?.message ?? 'no claims',
        ...unverifiedTokenInfo(token),
      })
      return null
    }

    const { claims } = data
    const userId = claims.sub
    const email = typeof claims.email === 'string' ? claims.email : ''
    const oauthClientId =
      typeof claims.client_id === 'string' ? claims.client_id : null

    const tenantContext = await cache.resolve(userId, () =>
      loadTenantContext(supabase, userId, email),
    )

    return {
      userId,
      tenantId: tenantContext.tenantId,
      displayName: tenantContext.displayName,
      email,
      features: tenantContext.features,
      aiMetadataEnabled: tenantContext.aiMetadataEnabled,
      oauthClientId,
      supabase,
      listBoards: createBoardLister(supabase),
      fetchRemoteImage: (url) => fetchRemoteImage(url),
      syncPublishJobs: async (pinIds) => {
        // Reconcile over the same path as the UI, but with the agent's
        // token-bound client (an MCP request carries no cookies). Best-effort:
        // reconcilePublishJobs never throws, so a scheduling write is never
        // broken by an MQ hiccup — the MQ reconcile job catches the rest.
        await reconcilePublishJobs(pinIds, supabase)
      },
    }
  }
}

/** Header and claim fields of an unverified JWT, for diagnosing rejections. */
function unverifiedTokenInfo(token: string): Record<string, unknown> {
  try {
    const [header, payload] = token
      .split('.')
      .slice(0, 2)
      .map((part) => JSON.parse(Buffer.from(part, 'base64url').toString()))
    return {
      alg: header.alg,
      kid: header.kid,
      iss: payload.iss,
      aud: payload.aud,
      exp: payload.exp,
      client_id: payload.client_id,
    }
  } catch {
    return { malformed: true, length: token.length }
  }
}

/** Upper bound for one image download, headers and body. */
const IMAGE_DOWNLOAD_TIMEOUT_MS = 20_000

/**
 * Production image fetch for `create_pin`: a plain HTTPS GET returning the
 * server-reported content type and the raw bytes. The tool enforces the
 * guardrails (HTTPS only, `image/*`, size cap); this just does the request.
 * The timeout covers headers and body, so one hanging host cannot block the
 * other images of a bulk call.
 */
export async function fetchRemoteImage(
  url: string,
  timeoutMs = IMAGE_DOWNLOAD_TIMEOUT_MS,
): Promise<FetchedImage> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) {
    throw new Error(`Bild-Download fehlgeschlagen (HTTP ${res.status}).`)
  }
  return {
    contentType: res.headers.get('content-type'),
    bytes: await res.arrayBuffer(),
  }
}

/**
 * Deployment base URL (no trailing slash). Prefers an explicit env override,
 * then Vercel's deployment URL, then localhost for dev.
 */
export function resolveBaseUrl(): string {
  const explicit = process.env.MCP_BASE_URL ?? process.env.SITE_URL
  if (explicit) return explicit.replace(/\/$/, '')
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`
  return 'http://localhost:3000'
}

/** Dependencies for the live `/mcp` handler, resolved from the environment. */
export function resolveMcpHandlerDeps(): McpHandlerDeps {
  return {
    authenticate: createSupabaseAuthenticate(),
    baseUrl: resolveBaseUrl(),
    authServerUrl: supabaseAuthIssuer(process.env.SUPABASE_URL!),
  }
}

/**
 * JSON response for the Protected Resource Metadata well-known endpoints.
 * CORS-open and cacheable; both the base and `/mcp`-bound routes serve this.
 */
export function protectedResourceMetadataResponse(): Response {
  const body = protectedResourceMetadata(
    resolveBaseUrl(),
    supabaseAuthIssuer(process.env.SUPABASE_URL!),
  )
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=3600',
    },
  })
}
