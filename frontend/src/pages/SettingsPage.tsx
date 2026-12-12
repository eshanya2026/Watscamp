import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Plus,
  RefreshCw,
  Settings as SettingsIcon,
  ShieldCheck,
  UserPlus,
  Users,
  Wifi,
} from 'lucide-react';
import { apiFetch } from '../api/client';
import { useAuth } from '../context/AuthContext';

interface ManagedUser {
  userId: string;
  name: string;
  email: string;
  role: 'Super Admin' | 'HR' | 'MS' | 'MD';
  active: boolean;
  lastLoginIst: string;
}

interface WatiSettingsInfo {
  mode: string;
  apiBaseUrl: string;
  channelNumber: string;
  tokenConfigured: boolean;
  maskedToken: string;
  webhookSecretConfigured: boolean;
  webhookPath: string;
  stats: {
    todayCount: number;
    overallCount: number;
    rateLimit429Count: number;
    failedCount: number;
    byOperation: Array<{ operation: string; total: number; okCount: number; errCount: number }>;
    recentLogs: Array<{
      id: string;
      operation: string;
      method: string;
      endpoint: string;
      statusCode: number;
      ok: boolean;
      durationMs: number;
      errorMessage: string;
      timestampIst: string;
    }>;
  };
  dbCounts: {
    liveTemplates: number;
    approvedTemplates: number;
    pendingTemplates: number;
    totalDispatchedRecipients: number;
  };
  waha?: {
    configured: boolean;
    baseUrl: string;
    session: string;
    webhookPath: string;
  };
}

const ROLES: Array<'Super Admin' | 'HR' | 'MS' | 'MD'> = ['Super Admin', 'HR', 'MS', 'MD'];

export function SettingsPage() {
  const { user, runtime, logout } = useAuth();
  const isSuperAdmin = user?.role === 'Super Admin';

  // Change password state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPasswords, setShowPasswords] = useState(false);
  const [pwPending, setPwPending] = useState(false);
  const [pwSuccess, setPwSuccess] = useState('');
  const [pwError, setPwError] = useState('');

  // Super Admin user management state
  const [users, setUsers] = useState<ManagedUser[]>([]);
  const [usersLoading, setUsersLoading] = useState(false);
  const [userMsg, setUserMsg] = useState('');
  const [userErr, setUserErr] = useState('');
  const [showAddUser, setShowAddUser] = useState(false);
  const [newName, setNewName] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newUserPassword, setNewUserPassword] = useState('');
  const [newRole, setNewRole] = useState<'Super Admin' | 'HR' | 'MS' | 'MD'>('HR');
  const [creatingUser, setCreatingUser] = useState(false);
  const [resetTargetId, setResetTargetId] = useState<string | null>(null);
  const [resetPasswordVal, setResetPasswordVal] = useState('');

  // Super Admin WATI settings & usage state
  const [watiInfo, setWatiInfo] = useState<WatiSettingsInfo | null>(null);
  const [watiLoading, setWatiLoading] = useState(false);
  const [watiTesting, setWatiTesting] = useState(false);
  const [watiTestResult, setWatiTestResult] = useState<{ ok: boolean; statusCode: number; message: string } | null>(null);
  const [wahaTesting, setWahaTesting] = useState(false);
  const [wahaTestResult, setWahaTestResult] = useState<{ ok: boolean; statusCode: number; message: string } | null>(null);

  const loadUsers = useCallback(async () => {
    if (!isSuperAdmin) return;
    setUsersLoading(true);
    try {
      const res = await apiFetch<{ success: boolean; users: ManagedUser[] }>('/users');
      setUsers(res.users || []);
    } catch (err) {
      setUserErr(err instanceof Error ? err.message : 'Unable to load users.');
    } finally {
      setUsersLoading(false);
    }
  }, [isSuperAdmin]);

  const loadWatiInfo = useCallback(async () => {
    if (!isSuperAdmin) return;
    setWatiLoading(true);
    try {
      const res = await apiFetch<{ success: boolean; wati: WatiSettingsInfo }>('/settings/wati');
      setWatiInfo(res.wati);
    } catch {
      // ignore
    } finally {
      setWatiLoading(false);
    }
  }, [isSuperAdmin]);

  useEffect(() => {
    void loadUsers();
    void loadWatiInfo();
  }, [loadUsers, loadWatiInfo]);

  async function handleTestWati() {
    setWatiTesting(true);
    setWatiTestResult(null);
    try {
      const res = await apiFetch<{ success: boolean; ok: boolean; statusCode: number; message: string }>('/settings/wati/test', {
        method: 'POST',
      });
      setWatiTestResult({ ok: res.ok, statusCode: res.statusCode, message: res.message });
      await loadWatiInfo();
    } catch (err) {
      setWatiTestResult({
        ok: false,
        statusCode: 0,
        message: err instanceof Error ? err.message : 'WATI connection test failed.',
      });
    } finally {
      setWatiTesting(false);
    }
  }

  async function handleTestWaha() {
    setWahaTesting(true);
    setWahaTestResult(null);
    try {
      const res = await apiFetch<{ success: boolean; ok: boolean; statusCode: number; message: string }>('/settings/waha/test', {
        method: 'POST',
      });
      setWahaTestResult({ ok: res.ok, statusCode: res.statusCode, message: res.message });
      await loadWatiInfo();
    } catch (err) {
      setWahaTestResult({
        ok: false,
        statusCode: 0,
        message: err instanceof Error ? err.message : 'WAHA connection test failed.',
      });
    } finally {
      setWahaTesting(false);
    }
  }

  async function handleChangePassword(e: React.FormEvent) {
    e.preventDefault();
    setPwError('');
    setPwSuccess('');
    if (newPassword.length < 6) {
      setPwError('New password must be at least 6 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPwError('New password and confirm password do not match.');
      return;
    }
    setPwPending(true);
    try {
      await apiFetch('/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      setPwSuccess('Password updated successfully.');
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
    } catch (err) {
      setPwError(err instanceof Error ? err.message : 'Unable to change password.');
    } finally {
      setPwPending(false);
    }
  }

  async function handleCreateUser(e: React.FormEvent) {
    e.preventDefault();
    setUserErr('');
    setUserMsg('');
    setCreatingUser(true);
    try {
      const res = await apiFetch<{ success: boolean; user: ManagedUser }>('/users', {
        method: 'POST',
        body: JSON.stringify({
          name: newName,
          email: newEmail,
          password: newUserPassword,
          role: newRole,
        }),
      });
      setUsers((prev) => [...prev, res.user]);
      setUserMsg(`Created user ${res.user.name} (${res.user.role}).`);
      setNewName('');
      setNewEmail('');
      setNewUserPassword('');
      setNewRole('HR');
      setShowAddUser(false);
    } catch (err) {
      setUserErr(err instanceof Error ? err.message : 'Unable to create user.');
    } finally {
      setCreatingUser(false);
    }
  }

  async function handleUpdateUser(
    targetUserId: string,
    updates: { role?: string; active?: boolean; newPassword?: string }
  ) {
    setUserErr('');
    setUserMsg('');
    try {
      const res = await apiFetch<{ success: boolean; user: ManagedUser }>(`/users/${targetUserId}`, {
        method: 'PATCH',
        body: JSON.stringify(updates),
      });
      setUsers((prev) => prev.map((u) => (u.userId === targetUserId ? res.user : u)));
      setUserMsg(
        updates.newPassword
          ? `Password reset for ${res.user.name}.`
          : `Updated ${res.user.name} (${res.user.role}, ${res.user.active ? 'Active' : 'Disabled'}).`
      );
      if (updates.newPassword) {
        setResetTargetId(null);
        setResetPasswordVal('');
      }
    } catch (err) {
      setUserErr(err instanceof Error ? err.message : 'Unable to update user.');
    }
  }

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="page-title">Settings</h1>
          <p className="text-[14px] text-[#56645C] mt-1">
            Account security, password management, and role-based access control.
          </p>
        </div>
      </header>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
        {/* Profile & Session Card */}
        <section className="ops-card p-6 space-y-5">
          <div className="flex items-start gap-3 pb-4 border-b border-[#EBF0EB]">
            <span className="w-10 h-10 rounded-xl bg-gradient-to-br from-[#094D47] to-[#032522] text-white shadow-md flex items-center justify-center shrink-0">
              <SettingsIcon className="w-5 h-5" aria-hidden="true" />
            </span>
            <div>
              <h2 className="section-title">Account & Channel Overview</h2>
              <p className="text-[13.5px] text-[#526663] mt-0.5">
                Your signed-in profile and active WhatsApp runtime.
              </p>
            </div>
          </div>

          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 text-[13.5px]">
            <div className="rounded-xl border border-[#D8E3E0] bg-white p-4">
              <dt className="text-[12px] font-medium text-[#526663]">Signed-in administrator</dt>
              <dd className="mt-1 font-semibold text-[#162624]">{user?.name}</dd>
              <dd className="text-[12.5px] text-[#526663] mt-0.5">{user?.email}</dd>
            </div>

            <div className="rounded-xl border border-[#D8E3E0] bg-white p-4">
              <dt className="text-[12px] font-medium text-[#526663]">Operational role</dt>
              <dd className="mt-1 font-semibold text-[#162624]">{user?.role}</dd>
              <dd className="text-[12.5px] text-[#526663] mt-0.5">
                Timezone: {runtime?.timezone || 'Asia/Kolkata'} (IST)
              </dd>
            </div>

            <div className="rounded-xl border border-[#D8E3E0] bg-white p-4 sm:col-span-2">
              <dt className="text-[12px] font-medium text-[#526663]">Messaging channel status</dt>
              <dd className="mt-1 font-semibold text-[#162624]">
                {runtime?.demoMode
                  ? 'Local Demo Mode (simulated WhatsApp dispatch & webhooks)'
                  : 'Live WhatsApp Business (Meta) Integration'}
              </dd>
              <dd className="text-[12.5px] text-[#526663] mt-0.5">
                AI drafting provider: {runtime?.aiProvider === 'groq' ? 'Groq fallback' : 'Gemini / shared AI router'}
              </dd>
            </div>
          </dl>

          <div className="pt-2 border-t border-[#EBF0EB] flex justify-end">
            <button
              type="button"
              onClick={() => logout()}
              className="btn-secondary h-10 px-4 text-[13px] text-[#A73535] border-[#E8CACA] hover:bg-[#FBEFEF]"
            >
              Sign out
            </button>
          </div>
        </section>

        {/* Change Password Card */}
        <section className="ops-card p-6 space-y-5">
          <div className="flex items-start justify-between gap-3 pb-4 border-b border-[#EBF0EB]">
            <div className="flex items-start gap-3">
              <span className="w-10 h-10 rounded-xl bg-[#E2F0ED] text-[#074742] flex items-center justify-center shrink-0">
                <KeyRound className="w-5 h-5" aria-hidden="true" />
              </span>
              <div>
                <h2 className="section-title">Change Password</h2>
                <p className="text-[13.5px] text-[#526663] mt-0.5">
                  Update your login password anytime (minimum 6 characters).
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowPasswords((v) => !v)}
              aria-label={showPasswords ? 'Hide passwords' : 'Show passwords'}
              className="btn-secondary h-8 px-2.5 text-[12px] inline-flex items-center gap-1"
            >
              {showPasswords ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
              {showPasswords ? 'Hide' : 'Show'}
            </button>
          </div>

          <form onSubmit={(e) => void handleChangePassword(e)} className="space-y-3.5">
            <div>
              <label className="block text-[12.5px] font-medium text-[#334155] mb-1">Current Password</label>
              <input
                type={showPasswords ? 'text' : 'password'}
                required
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                className="field w-full px-3 py-2 text-[13.5px]"
                placeholder="Enter current password"
              />
            </div>
            <div>
              <label className="block text-[12.5px] font-medium text-[#334155] mb-1">New Password</label>
              <input
                type={showPasswords ? 'text' : 'password'}
                required
                minLength={6}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                className="field w-full px-3 py-2 text-[13.5px]"
                placeholder="At least 6 characters"
              />
            </div>
            <div>
              <label className="block text-[12.5px] font-medium text-[#334155] mb-1">Confirm New Password</label>
              <input
                type={showPasswords ? 'text' : 'password'}
                required
                minLength={6}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                className="field w-full px-3 py-2 text-[13.5px]"
                placeholder="Re-enter new password"
              />
            </div>

            {pwError && (
              <div role="alert" className="rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-3 py-2 text-[13px] text-[#991B1B]">
                {pwError}
              </div>
            )}
            {pwSuccess && (
              <div className="rounded-xl border border-[#A6CBC4] bg-[#E2F0ED] px-3 py-2 text-[13px] text-[#074742] flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                {pwSuccess}
              </div>
            )}

            <div className="pt-1 flex justify-end">
              <button
                type="submit"
                disabled={pwPending}
                className="btn-primary h-10 px-4 text-[13px] disabled:opacity-60"
              >
                {pwPending ? 'Updating…' : 'Update Password'}
              </button>
            </div>
          </form>
        </section>
      </div>

      {/* User & Role Management (Super Admin Only) */}
      {isSuperAdmin && (
        <section className="ops-card p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-[#EBF0EB]">
            <div className="flex items-start gap-3">
              <span className="w-10 h-10 rounded-xl bg-[#EFF6FF] text-[#1D4ED8] flex items-center justify-center shrink-0">
                <Users className="w-5 h-5" aria-hidden="true" />
              </span>
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="section-title">User & Role Management</h2>
                  <span className="inline-flex items-center gap-1 rounded-full bg-[#E2F0ED] px-2.5 py-0.5 text-[11px] font-semibold text-[#074742]">
                    <ShieldCheck className="w-3 h-3" /> Super Admin Only
                  </span>
                </div>
                <p className="text-[13.5px] text-[#526663] mt-0.5">
                  Create staff logins, assign roles (Super Admin, HR, MS, MD), activate/disable accounts, or reset passwords.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowAddUser((v) => !v)}
              className="btn-primary h-9 px-3.5 text-[13px] inline-flex items-center gap-1.5"
            >
              {showAddUser ? <Plus className="w-4 h-4 rotate-45" /> : <UserPlus className="w-4 h-4" />}
              {showAddUser ? 'Cancel' : 'Add User'}
            </button>
          </div>

          {showAddUser && (
            <form
              onSubmit={(e) => void handleCreateUser(e)}
              className="rounded-xl border border-[#CDE0DA] bg-[#F7FAF9] p-4 grid grid-cols-1 md:grid-cols-5 gap-3 items-end"
            >
              <div>
                <label className="block text-[12px] font-medium text-[#334155] mb-1">Full Name</label>
                <input
                  type="text"
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="e.g. Dr. Priya"
                  className="field w-full px-3 py-2 text-[13px]"
                />
              </div>
              <div>
                <label className="block text-[12px] font-medium text-[#334155] mb-1">Email</label>
                <input
                  type="email"
                  required
                  value={newEmail}
                  onChange={(e) => setNewEmail(e.target.value)}
                  placeholder="user@mapims.org"
                  className="field w-full px-3 py-2 text-[13px]"
                />
              </div>
              <div>
                <label className="block text-[12px] font-medium text-[#334155] mb-1">Password</label>
                <input
                  type="password"
                  required
                  minLength={6}
                  value={newUserPassword}
                  onChange={(e) => setNewUserPassword(e.target.value)}
                  placeholder="Min 6 chars"
                  className="field w-full px-3 py-2 text-[13px]"
                />
              </div>
              <div>
                <label className="block text-[12px] font-medium text-[#334155] mb-1">Role</label>
                <select
                  value={newRole}
                  onChange={(e) => setNewRole(e.target.value as ManagedUser['role'])}
                  className="field w-full px-3 py-2 text-[13px]"
                >
                  {ROLES.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              </div>
              <button
                type="submit"
                disabled={creatingUser}
                className="btn-primary h-9 px-4 text-[13px] disabled:opacity-60"
              >
                {creatingUser ? 'Creating…' : 'Create User'}
              </button>
            </form>
          )}

          {userErr && (
            <div role="alert" className="rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-3 py-2 text-[13px] text-[#991B1B]">
              {userErr}
            </div>
          )}
          {userMsg && (
            <div className="rounded-xl border border-[#A6CBC4] bg-[#E2F0ED] px-3 py-2 text-[13px] text-[#074742]">
              {userMsg}
            </div>
          )}

          <div className="overflow-x-auto rounded-xl border border-[#DCE3DD]">
            <table className="w-full text-left text-[13px]">
              <thead className="bg-[#EEF4F2] text-[#074742] font-semibold border-b border-[#DCE3DD]">
                <tr>
                  <th className="px-4 py-3">Name & Email</th>
                  <th className="px-4 py-3">Role</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Last Login (IST)</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#EEF3F1] bg-white">
                {usersLoading && users.length === 0 && (
                  <tr>
                    <td colSpan={5} className="px-4 py-6 text-center text-[#56645C]">
                      Loading users…
                    </td>
                  </tr>
                )}
                {users.map((u) => {
                  const isSelf = u.userId === user?.userId;
                  return (
                    <tr key={u.userId} className="hover:bg-[#F7FAF9]">
                      <td className="px-4 py-3">
                        <div className="font-semibold text-[#18251F]">
                          {u.name} {isSelf && <span className="text-[11px] text-[#0D9488]">(You)</span>}
                        </div>
                        <div className="text-[12px] text-[#56645C]">{u.email}</div>
                      </td>
                      <td className="px-4 py-3">
                        <select
                          aria-label={`Role for ${u.name}`}
                          value={u.role}
                          onChange={(e) => void handleUpdateUser(u.userId, { role: e.target.value })}
                          className="field px-2.5 py-1.5 text-[12.5px]"
                        >
                          {ROLES.map((r) => (
                            <option key={r} value={r}>
                              {r}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`inline-flex rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                            u.active ? 'bg-[#E2F0ED] text-[#074742]' : 'bg-[#FEE2E2] text-[#991B1B]'
                          }`}
                        >
                          {u.active ? 'Active' : 'Disabled'}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-[12px] text-[#56645C] tabular-nums">{u.lastLoginIst}</td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center gap-2">
                          {resetTargetId === u.userId ? (
                            <div className="inline-flex items-center gap-1.5">
                              <input
                                type="password"
                                minLength={6}
                                value={resetPasswordVal}
                                onChange={(e) => setResetPasswordVal(e.target.value)}
                                placeholder="New password"
                                className="field w-32 px-2 py-1 text-[12px]"
                              />
                              <button
                                type="button"
                                onClick={() => void handleUpdateUser(u.userId, { newPassword: resetPasswordVal })}
                                className="btn-primary h-7 px-2.5 text-[11.5px]"
                              >
                                Save
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setResetTargetId(null);
                                  setResetPasswordVal('');
                                }}
                                className="btn-secondary h-7 px-2 text-[11.5px]"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                setResetTargetId(u.userId);
                                setResetPasswordVal('');
                              }}
                              className="btn-secondary h-8 px-2.5 text-[12px]"
                            >
                              Reset Password
                            </button>
                          )}
                          {!isSelf && (
                            <button
                              type="button"
                              onClick={() => void handleUpdateUser(u.userId, { active: !u.active })}
                              className={`h-8 px-2.5 rounded-lg text-[12px] font-medium border ${
                                u.active
                                  ? 'border-[#FECACA] text-[#991B1B] hover:bg-[#FEF2F2]'
                                  : 'border-[#A6CBC4] text-[#074742] hover:bg-[#E2F0ED]'
                              }`}
                            >
                              {u.active ? 'Disable' : 'Enable'}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* WATI & WhatsApp Gateway (Super Admin Only) */}
      {isSuperAdmin && (
        <section className="ops-card p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-[#EBF0EB]">
            <div className="flex items-start gap-3">
              <span className="w-10 h-10 rounded-xl bg-[#E2F0ED] text-[#074742] flex items-center justify-center shrink-0">
                <Wifi className="w-5 h-5" aria-hidden="true" />
              </span>
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <h2 className="section-title">WATI &amp; WhatsApp Gateway</h2>
                  <span
                    className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold uppercase ${
                      watiInfo?.mode === 'live'
                        ? 'bg-[#DCFCE7] text-[#166534]'
                        : 'bg-[#FEF3C7] text-[#92400E]'
                    }`}
                  >
                    {watiInfo?.mode || runtime?.watiMode || 'demo'} mode
                  </span>
                  <span className="inline-flex items-center gap-1 rounded-full bg-[#E2F0ED] px-2.5 py-0.5 text-[11px] font-semibold text-[#074742]">
                    <ShieldCheck className="w-3 h-3" /> Super Admin Only
                  </span>
                </div>
                <p className="text-[13.5px] text-[#526663] mt-0.5">
                  Gateway connection status, webhook path, live template counts, and WATI API call tracking.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void loadWatiInfo()}
                disabled={watiLoading}
                className="btn-secondary h-9 px-3 text-[12.5px] inline-flex items-center gap-1.5"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${watiLoading ? 'animate-spin' : ''}`} />
                Refresh
              </button>
              <button
                type="button"
                onClick={() => void handleTestWati()}
                disabled={watiTesting}
                className="btn-primary h-9 px-3.5 text-[13px] inline-flex items-center gap-1.5 disabled:opacity-60"
              >
                <Activity className="w-4 h-4" />
                {watiTesting ? 'Testing…' : 'Test Connection'}
              </button>
            </div>
          </div>

          {watiTestResult && (
            <div
              role="status"
              className={`rounded-xl border px-3.5 py-2.5 text-[13px] flex items-center justify-between gap-2 ${
                watiTestResult.ok
                  ? 'border-[#A6CBC4] bg-[#E2F0ED] text-[#074742]'
                  : 'border-[#FECACA] bg-[#FEF2F2] text-[#991B1B]'
              }`}
            >
              <span>{watiTestResult.message}</span>
              <span className="text-[11.5px] font-semibold uppercase">HTTP {watiTestResult.statusCode || 'ERR'}</span>
            </div>
          )}

          {watiInfo && (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-[13px]">
                <div className="rounded-xl border border-[#DCE3DD] bg-[#F7FAF9] p-3.5">
                  <div className="text-[11.5px] text-[#607572] font-medium">API Base URL</div>
                  <div className="mt-1 font-medium text-[#18251F] truncate" title={watiInfo.apiBaseUrl}>
                    {watiInfo.apiBaseUrl}
                  </div>
                </div>
                <div className="rounded-xl border border-[#DCE3DD] bg-[#F7FAF9] p-3.5">
                  <div className="text-[11.5px] text-[#607572] font-medium">API Token</div>
                  <div className="mt-1 font-mono text-[12.5px] text-[#18251F]">
                    {watiInfo.tokenConfigured ? watiInfo.maskedToken : 'Missing'}
                  </div>
                </div>
                <div className="rounded-xl border border-[#DCE3DD] bg-[#F7FAF9] p-3.5">
                  <div className="text-[11.5px] text-[#607572] font-medium">Channel Number</div>
                  <div className="mt-1 font-medium text-[#18251F]">{watiInfo.channelNumber}</div>
                </div>
                <div className="rounded-xl border border-[#DCE3DD] bg-[#F7FAF9] p-3.5">
                  <div className="text-[11.5px] text-[#607572] font-medium">Webhook Endpoint</div>
                  <div className="mt-1 font-mono text-[12px] text-[#18251F]">
                    {watiInfo.webhookPath}{' '}
                    <span className="text-[#607572]">
                      ({watiInfo.webhookSecretConfigured ? 'Secret OK' : 'No secret'})
                    </span>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                <div className="rounded-xl border border-[#DCE3DD] bg-white p-4">
                  <div className="text-[12px] text-[#607572] font-medium">Today&apos;s WATI Calls</div>
                  <div className="mt-1 text-[24px] font-semibold text-[#074742] tabular-nums">
                    {watiInfo.stats.todayCount}
                  </div>
                </div>
                <div className="rounded-xl border border-[#DCE3DD] bg-white p-4">
                  <div className="text-[12px] text-[#607572] font-medium">Overall Logged Calls</div>
                  <div className="mt-1 text-[24px] font-semibold text-[#18251F] tabular-nums">
                    {watiInfo.stats.overallCount}
                  </div>
                </div>
                <div className="rounded-xl border border-[#DCE3DD] bg-white p-4">
                  <div className="text-[12px] text-[#607572] font-medium">Rate Limit Hits (429)</div>
                  <div className={`mt-1 text-[24px] font-semibold tabular-nums ${watiInfo.stats.rateLimit429Count > 0 ? 'text-[#B91C1C]' : 'text-[#18251F]'}`}>
                    {watiInfo.stats.rateLimit429Count}
                  </div>
                </div>
                <div className="rounded-xl border border-[#DCE3DD] bg-white p-4">
                  <div className="text-[12px] text-[#607572] font-medium">Live Templates</div>
                  <div className="mt-1 text-[24px] font-semibold text-[#18251F] tabular-nums">
                    {watiInfo.dbCounts.liveTemplates}
                  </div>
                  <div className="text-[11.5px] text-[#607572] mt-0.5">
                    {watiInfo.dbCounts.approvedTemplates} approved · {watiInfo.dbCounts.pendingTemplates} pending
                  </div>
                </div>
              </div>

              {watiInfo.stats.byOperation.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {watiInfo.stats.byOperation.map((op) => (
                    <span
                      key={op.operation}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[#DCE3DD] bg-[#F7FAF9] px-2.5 py-1 text-[12px] text-[#334155]"
                    >
                      <span className="font-semibold text-[#074742]">{op.operation}</span>
                      <span className="tabular-nums">{op.total}</span>
                      {op.errCount > 0 && (
                        <span className="text-[#B91C1C] tabular-nums">({op.errCount} err)</span>
                      )}
                    </span>
                  ))}
                </div>
              )}

              <div className="overflow-x-auto rounded-xl border border-[#DCE3DD]">
                <table className="w-full text-left text-[12.5px]">
                  <thead className="bg-[#EEF4F2] text-[#074742] font-semibold border-b border-[#DCE3DD]">
                    <tr>
                      <th className="px-4 py-2.5">Time (IST)</th>
                      <th className="px-4 py-2.5">Operation</th>
                      <th className="px-4 py-2.5">Endpoint</th>
                      <th className="px-4 py-2.5">Status</th>
                      <th className="px-4 py-2.5 text-right">Latency</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EBF0EB] bg-white">
                    {watiInfo.stats.recentLogs.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="px-4 py-6 text-center text-[#607572]">
                          No WATI API calls logged yet. Click &ldquo;Test Connection&rdquo; or submit a template to see live call logs.
                        </td>
                      </tr>
                    ) : (
                      watiInfo.stats.recentLogs.map((log) => (
                        <tr key={log.id} className="hover:bg-[#F7FAF9]">
                          <td className="px-4 py-2.5 whitespace-nowrap text-[#526663] tabular-nums">{log.timestampIst}</td>
                          <td className="px-4 py-2.5 font-medium text-[#18251F]">{log.operation}</td>
                          <td className="px-4 py-2.5 font-mono text-[11.5px] text-[#526663]">
                            {log.method} {log.endpoint}
                          </td>
                          <td className="px-4 py-2.5">
                            <span
                              className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                                log.ok
                                  ? 'bg-[#DCFCE7] text-[#166534]'
                                  : log.statusCode === 429
                                    ? 'bg-[#FEF3C7] text-[#92400E]'
                                    : 'bg-[#FEE2E2] text-[#991B1B]'
                              }`}
                            >
                              {log.statusCode || 'ERR'}
                            </span>
                          </td>
                          <td className="px-4 py-2.5 text-right text-[#526663] tabular-nums">{log.durationMs} ms</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>

              {watiInfo.waha && (
                <div className="rounded-xl border border-[#DCE3DD] bg-[#F7FAF9] p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <h3 className="text-[14px] font-semibold text-[#18251F]">WAHA Fail-Safe Gateway</h3>
                        <span
                          className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                            watiInfo.waha.configured
                              ? 'bg-[#DCFCE7] text-[#166534]'
                              : 'bg-[#FEF3C7] text-[#92400E]'
                          }`}
                        >
                          {watiInfo.waha.configured ? 'Configured' : 'API Key Missing'}
                        </span>
                      </div>
                      <p className="text-[12.5px] text-[#526663] mt-0.5">
                        Automatically takes over if WATI hits 429 rate limits or fails. Session:{' '}
                        <span className="font-mono text-[#18251F]">{watiInfo.waha.session}</span> · Webhook:{' '}
                        <span className="font-mono text-[#18251F]">{watiInfo.waha.webhookPath}</span>
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleTestWaha()}
                      disabled={wahaTesting}
                      className="btn-secondary h-8 px-3 text-[12.5px] inline-flex items-center gap-1.5 disabled:opacity-60"
                    >
                      <Activity className="w-3.5 h-3.5" />
                      {wahaTesting ? 'Testing WAHA…' : 'Test WAHA'}
                    </button>
                  </div>
                  {wahaTestResult && (
                    <div
                      role="status"
                      className={`rounded-xl border px-3 py-2 text-[12.5px] flex items-center justify-between gap-2 ${
                        wahaTestResult.ok
                          ? 'border-[#A6CBC4] bg-[#E2F0ED] text-[#074742]'
                          : 'border-[#FECACA] bg-[#FEF2F2] text-[#991B1B]'
                      }`}
                    >
                      <span>{wahaTestResult.message}</span>
                      <span className="text-[11px] font-semibold uppercase">HTTP {wahaTestResult.statusCode || 'ERR'}</span>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </section>
      )}
    </div>
  );
}
