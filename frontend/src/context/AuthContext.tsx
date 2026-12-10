import React, { createContext, useContext, useEffect, useState } from 'react';
import { apiFetch, getStoredToken, setStoredToken } from '../api/client';
import { AuthUser, RuntimeInfo } from '../types';

interface AuthContextValue {
  user: AuthUser | null;
  runtime: RuntimeInfo | null;
  loading: boolean;
  login: (email: string, password: string, remember?: boolean) => Promise<void>;
  logout: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [runtime, setRuntime] = useState<RuntimeInfo | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    async function init() {
      try {
        const health = await apiFetch<{
          demoMode: boolean;
          watiMode: 'demo' | 'live';
          aiProvider: 'gemini' | 'groq';
          timezone: string;
        }>('/health');
        if (active) {
          setRuntime({
            demoMode: health.demoMode,
            watiMode: health.watiMode,
            aiProvider: health.aiProvider,
            timezone: health.timezone,
          });
        }
      } catch {
        // ignore health check error
      }

      const token = getStoredToken();
      if (!token) {
        if (active) setLoading(false);
        return;
      }

      try {
        const me = await apiFetch<{ user: AuthUser; runtime: RuntimeInfo }>('/auth/me');
        if (active) {
          setUser(me.user);
          setRuntime(me.runtime);
        }
      } catch {
        setStoredToken(null);
      } finally {
        if (active) setLoading(false);
      }
    }
    void init();
    return () => {
      active = false;
    };
  }, []);

  async function login(email: string, password: string, remember = true) {
    const res = await apiFetch<{ token: string; user: AuthUser; runtime: RuntimeInfo }>(
      '/auth/login',
      {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      }
    );
    setStoredToken(res.token, remember);
    setUser(res.user);
    setRuntime(res.runtime);
  }

  function logout() {
    apiFetch('/auth/logout', { method: 'POST' }).catch(() => {});
    setStoredToken(null);
    setUser(null);
  }

  return (
    <AuthContext.Provider value={{ user, runtime, loading, login, logout }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}

