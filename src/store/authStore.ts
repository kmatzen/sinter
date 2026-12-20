import { create } from 'zustand';
import type { ProviderName } from '../storage/types';
import {
  startSignIn as startOAuth,
  completeSignIn,
  refreshGoogleToken,
  fetchUserProfile,
  RefreshError,
} from '../auth/oauth';
import { clearProviderCaches } from '../storage/providerCache';

const AUTH_KEY = 'sinter_auth';

/** Only callers using the same credentials may join a refresh. */
let refreshInFlight: { source: PersistedAuth; promise: Promise<string> } | null = null;

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  avatar_url: string;
  provider: ProviderName;
}

interface PersistedAuth {
  /** Distinguishes repeat sign-ins even if the provider reuses credentials. */
  sessionId?: string;
  provider: ProviderName;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  user: AuthUser;
}

interface AuthState {
  user: AuthUser | null;
  loading: boolean;
  checked: boolean;

  checkAuth: () => Promise<void>;
  signIn: (provider: ProviderName) => Promise<void>;
  completeOAuthCallback: () => Promise<void>;
  logout: () => Promise<void>;
  /** Returns a valid access token for the current user's provider, refreshing if needed. */
  getAccessToken: () => Promise<string>;
}

function readPersisted(): PersistedAuth | null {
  try {
    const raw = localStorage.getItem(AUTH_KEY);
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid auth envelope');
    const auth = value as Record<string, unknown>;
    if (auth.sessionId !== undefined && (typeof auth.sessionId !== 'string' || !auth.sessionId || auth.sessionId.length > 128)) {
      throw new Error('invalid session id');
    }
    if (auth.provider !== 'google' && auth.provider !== 'github') throw new Error('invalid auth provider');
    if (typeof auth.accessToken !== 'string' || !auth.accessToken.trim() || auth.accessToken.length > 64 * 1024) {
      throw new Error('invalid access token');
    }
    if (auth.refreshToken !== null && (typeof auth.refreshToken !== 'string' || !auth.refreshToken.trim() || auth.refreshToken.length > 64 * 1024)) {
      throw new Error('invalid refresh token');
    }
    if (typeof auth.expiresAt !== 'number' || !Number.isFinite(auth.expiresAt) || auth.expiresAt < 0) {
      throw new Error('invalid token expiry');
    }
    if (!auth.user || typeof auth.user !== 'object' || Array.isArray(auth.user)) throw new Error('invalid auth user');
    const user = auth.user as Record<string, unknown>;
    const boundedString = (field: string, max: number, required = false) => {
      const item = user[field];
      return typeof item === 'string' && item.length <= max && (!required || !!item.trim());
    };
    if (!boundedString('id', 512, true) || !boundedString('email', 2_048) ||
        !boundedString('name', 2_048, true) || !boundedString('avatar_url', 16_384) ||
        user.provider !== auth.provider) {
      throw new Error('invalid auth user');
    }
    return auth as unknown as PersistedAuth;
  } catch {
    // Corrupt or stale structural data must not keep hydrating a phantom
    // signed-in state on every launch. Storage itself can be unavailable, so
    // clearing remains best effort.
    try { localStorage.removeItem(AUTH_KEY); } catch { /* unavailable storage */ }
    return null;
  }
}

function writePersisted(auth: PersistedAuth | null) {
  if (auth) localStorage.setItem(AUTH_KEY, JSON.stringify(auth));
  else localStorage.removeItem(AUTH_KEY);
}

function ownsSession(user: AuthUser | null, auth: PersistedAuth) {
  return user?.provider === auth.provider && user.id === auth.user.id;
}

function sameCredentials(source: PersistedAuth, current: PersistedAuth) {
  // Older records lack sessionId. Comparing the token snapshot also detects
  // a competing refresh in another tab within a single sign-in.
  return ownsSession(source.user, current) && source.sessionId === current.sessionId &&
    source.refreshToken === current.refreshToken && source.accessToken === current.accessToken &&
    source.expiresAt === current.expiresAt;
}

export const useAuthStore = create<AuthState>((set, get) => ({
  user: null,
  loading: true,
  checked: false,

  checkAuth: async () => {
    const persisted = readPersisted();
    if (!persisted) {
      set({ user: null, loading: false, checked: true });
      return;
    }
    set({ user: persisted.user, loading: false, checked: true });
  },

  signIn: async (provider) => {
    await startOAuth(provider);
    // startOAuth navigates away; this resolves only if redirect doesn't happen.
  },

  completeOAuthCallback: async () => {
    const result = await completeSignIn();
    const profile = await fetchUserProfile(result.provider, result.accessToken);
    const user: AuthUser = { ...profile, provider: result.provider };
    writePersisted({
      sessionId: crypto.randomUUID(),
      provider: result.provider,
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      expiresAt: result.expiresAt,
      user,
    });
    set({ user, loading: false, checked: true });
  },

  logout: async () => {
    writePersisted(null);
    clearProviderCaches();
    set({ user: null });
    window.location.href = '/';
  },

  getAccessToken: async () => {
    if (!get().checked && !get().user) await get().checkAuth();
    const persisted = readPersisted();
    if (!persisted) throw new Error('Not signed in');
    if (!ownsSession(get().user, persisted)) {
      throw new Error('Cloud account changed in another tab. Reload to continue.');
    }

    // Refresh Google tokens that are within 60s of expiry.
    const needsRefresh =
      persisted.provider === 'google' &&
      persisted.expiresAt &&
      Date.now() > persisted.expiresAt - 60_000;
    if (!needsRefresh) return persisted.accessToken;

    if (!persisted.refreshToken) {
      // Refresh token missing: force re-auth.
      writePersisted(null);
      set({ user: null });
      throw new Error('Session expired — please sign in again');
    }

    // See specs/TokenRefresh.tla. Recheck the owner and credential snapshot
    // before either writing or revoking a session across an async boundary.
    if (refreshInFlight && sameCredentials(refreshInFlight.source, persisted)) return refreshInFlight.promise;
    const refreshToken = persisted.refreshToken;
    const promise = (async () => {
      try {
        const refreshed = await refreshGoogleToken(refreshToken);
        const current = readPersisted();
        if (!current) throw new Error('Signed out during refresh');
        if (!sameCredentials(persisted, current) || !ownsSession(get().user, current)) {
          throw new Error('Cloud session changed during refresh. Try again.');
        }
        writePersisted({ ...current, accessToken: refreshed.accessToken, expiresAt: refreshed.expiresAt });
        return refreshed.accessToken;
      } catch (err) {
        if (err instanceof RefreshError && err.definitive) {
          const current = readPersisted();
          if (current && sameCredentials(persisted, current) && ownsSession(get().user, current)) {
            writePersisted(null);
            set({ user: null });
          }
        }
        throw err;
      }
    })();
    refreshInFlight = { source: persisted, promise };
    try {
      return await promise;
    } finally {
      if (refreshInFlight?.promise === promise) refreshInFlight = null;
    }
  },
}));

export function getCurrentProvider(): ProviderName | null {
  return readPersisted()?.provider ?? null;
}

/** Read the same persisted identity as getAccessToken, including cross-tab sign-ins. */
export function getCurrentAccountId(): string | null {
  return readPersisted()?.user.id ?? null;
}
