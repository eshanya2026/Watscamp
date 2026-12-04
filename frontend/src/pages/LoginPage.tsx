import { FormEvent, useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { ShieldCheck } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { BrandMark } from '../components/Layout';

export function LoginPage() {
  const { user, login } = useAuth();
  const navigate = useNavigate();

  const [email, setEmail] = useState('superadmin@mapims.org');
  const [password, setPassword] = useState('mapims2026');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  if (user) {
    return <Navigate to="/dashboard" replace />;
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      await login(email.trim(), password);
      navigate('/dashboard', { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-[#EAF2F0] via-[#F4F8F7] to-[#D8EAE6] flex flex-col items-center justify-center p-5">
      <div className="w-full max-w-[440px] space-y-6">
        <div className="flex flex-col items-center text-center gap-3">
          <BrandMark />
          <p className="text-[13px] text-[#445C59] max-w-[340px]">
            Hospital staff communications portal for creating, reviewing, and tracking WhatsApp notices.
          </p>
        </div>

        <div className="ops-card p-6 md:p-7 space-y-5">
          <div className="flex items-center justify-between gap-2 pb-3 border-b border-[#DCE7E4]">
            <div>
              <h1 className="text-[18px] leading-[26px] font-semibold text-[#0F2321]">
                Administrator sign in
              </h1>
              <p className="text-[13px] text-[#445C59] mt-0.5">
                Use your MAPIMS staff communications credentials.
              </p>
            </div>
            <span className="w-9 h-9 rounded-xl bg-gradient-to-br from-[#094D47] to-[#032522] text-white shadow-md flex items-center justify-center shrink-0">
              <ShieldCheck className="w-4.5 h-4.5" aria-hidden="true" />
            </span>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label htmlFor="login-email" className="block text-[13px] font-medium text-[#18251F] mb-1.5">
                Email
              </label>
              <input
                id="login-email"
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="username"
                className="field w-full h-[44px] px-3.5 text-[14px]"
              />
            </div>

            <div>
              <label htmlFor="login-password" className="block text-[13px] font-medium text-[#18251F] mb-1.5">
                Password
              </label>
              <input
                id="login-password"
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                className="field w-full h-[44px] px-3.5 text-[14px]"
              />
            </div>

            {error && (
              <div
                role="alert"
                className="text-[13px] text-[#A73535] bg-[#FBEFEF] border border-[#EBC7C7] rounded-[8px] px-3.5 py-2.5"
              >
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="btn-primary w-full h-[44px] text-[14px] disabled:opacity-60"
            >
              {submitting ? 'Signing in…' : 'Sign in'}
            </button>
          </form>

          <div className="pt-4 border-t border-[#EBF0EB]">
            <div className="text-[12px] font-medium text-[#56645C] mb-2">
              Quick-fill seeded staff roles
            </div>
            <div className="grid grid-cols-3 gap-2">
              {[
                { label: 'Super Admin', email: 'superadmin@mapims.org', pass: 'mapims2026' },
                { label: 'HR Head', email: 'hr@mapims.org', pass: 'mapims2026' },
                { label: 'MS Office', email: 'ms@mapims.org', pass: 'mapims2026' },
              ].map((acct) => (
                <button
                  key={acct.email}
                  type="button"
                  onClick={() => {
                    setEmail(acct.email);
                    setPassword(acct.pass);
                  }}
                  className="btn-secondary h-9 px-2 text-[12px] truncate"
                >
                  {acct.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
