import { FormEvent, useRef, useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import './login.css';

const QUICK_ROLES = [
  { label: 'Super Admin', email: 'superadmin@mapims.org', pass: 'mapims2026' },
  { label: 'HR Head', email: 'hr@mapims.org', pass: 'mapims2026' },
  { label: 'MS Office', email: 'ms@mapims.org', pass: 'mapims2026' },
];

export function LoginPage() {
  const { user, login } = useAuth();
  const navigate = useNavigate();
  const background = useRef<HTMLDivElement>(null);

  const [email, setEmail] = useState('superadmin@mapims.org');
  const [password, setPassword] = useState('mapims2026');
  const [remember, setRemember] = useState(true);
  const [showHelp, setShowHelp] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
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
      await login(email.trim(), password, remember);
      navigate('/dashboard', { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main
      className="aph-login"
      onPointerMove={(event) => {
        if (event.pointerType !== 'mouse' || !background.current) return;
        const x = (event.clientX / window.innerWidth * 2 - 1) * 8;
        const y = (event.clientY / window.innerHeight * 2 - 1) * 8;
        background.current.style.setProperty('--orb-x', `${x}px`);
        background.current.style.setProperty('--orb-y', `${y}px`);
      }}
    >
      <div ref={background} className="bg-animation" aria-hidden="true">
          <div className="orb"></div>
          <div className="orb"></div>
          <div className="orb"></div>
          <div className="orb"></div>
      </div>
      <div className="grid-overlay"></div>

      <div className="page-wrapper">

          <div className="left-panel">
              <div className="top-bar">
                  <div className="brand">
                      <img src="/hospital-emblem.png" width="44" height="66" alt="" className="shrink-0 rounded-md" />
                      <div className="brand-text">
                          <h1>Adhiparasakthi Hospitals</h1>
                          <span>Employee Communication Center</span>
                      </div>
                  </div>
                  <div className="status-badge">
                      <div className="status-dot"></div>
                      Live Dispatch & Meta Utility Ready
                  </div>
              </div>

              <div className="center-content">
                  <div className="hero-visual" aria-hidden="true">
                      <div className="central-node">
                          <svg viewBox="0 0 24 24">
                              <path
                                  d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm0 14H5.17L4 17.17V4h16v12z" />
                              <path d="M7 9h2v2H7zm4 0h2v2h-2zm4 0h2v2h-2z" />
                          </svg>
                      </div>
                      <div className="orbit-ring"></div>
                      <div className="orbit-ring"></div>
                      <div className="satellite">
                          <svg viewBox="0 0 24 24">
                              <path
                                  d="M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z" />
                          </svg>
                      </div>
                      <div className="satellite">
                          <svg viewBox="0 0 24 24">
                              <path
                                  d="M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 4l-8 5-8-5V6l8 5 8-5v2z" />
                          </svg>
                      </div>
                      <div className="satellite">
                          <svg viewBox="0 0 24 24">
                              <path
                                  d="M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm-5 14H7v-2h7v2zm3-4H7v-2h10v2zm0-4H7V7h10v2z" />
                          </svg>
                      </div>
                      <div className="satellite">
                          <svg viewBox="0 0 24 24">
                              <path
                                  d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-2 15l-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8l-9 9z" />
                          </svg>
                      </div>
                      <div className="satellite">
                          <svg viewBox="0 0 24 24">
                              <path
                                  d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z" />
                          </svg>
                      </div>
                      <div className="satellite">
                          <svg viewBox="0 0 24 24">
                              <path
                                  d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.07.62-.07.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z" />
                          </svg>
                      </div>
                      <svg className="dispatch-paths" aria-hidden="true" viewBox="0 0 320 280" preserveAspectRatio="none">
                          {['160 58', '272 140', '160 222', '48 140', '253 71', '67 209'].map((endpoint) => (
                              <path
                                  key={endpoint}
                                  className="dispatch-pulse"
                                  d={`M160 140L${endpoint}`}
                                  pathLength="100"
                              />
                          ))}
                      </svg>
                  </div>

                  <div className="hero-title">
                      <h2>APH <span className="gradient-text">Connect</span></h2>
                      <p>One Platform. Every Employee. Connected. Streamline hospital communication across all
                          departments.</p>
                  </div>

                  <div className="feature-pills">
                      <div className="feature-pill"><span className="pill-icon">💬</span> Real-time Messaging</div>
                      <div className="feature-pill"><span className="pill-icon">📋</span> Task Management</div>
                      <div className="feature-pill"><span className="pill-icon">🔔</span> Smart Alerts</div>
                      <div className="feature-pill"><span className="pill-icon">📊</span> Analytics</div>
                  </div>
              </div>

              <div className="bottom-bar">
                  <span>© 2026 Adhiparasakthi Hospitals. All rights reserved.</span>

              </div>
          </div>


          <div className="right-panel">
              <div className="login-card">
                  <div className="login-header">
                      <div className="secure-tag">
                          <span className="lock-icon">🔒</span>
                          Secure Access
                      </div>
                      <h2>Administrator Sign In</h2>
                      <p>Use your APH Connect credentials to continue</p>
                  </div>

                  <form onSubmit={handleSubmit}>
                      <div className="form-group">
                          <label htmlFor="login-email">Email Address</label>
                          <div className="input-wrapper">
                              <svg className="input-icon" viewBox="0 0 24 24">
                                  <path
                                      d="M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 4l-8 5-8-5V6l8 5 8-5v2z" />
                              </svg>
                              <input id="login-email" type="email" autoComplete="username" required value={email} onChange={(event) => setEmail(event.target.value)} placeholder="Enter your email" />
                          </div>
                      </div>

                      <div className="form-group">
                          <label htmlFor="login-password">Password</label>
                          <div className="input-wrapper">
                              <svg className="input-icon" viewBox="0 0 24 24">
                                  <path
                                      d="M18 8h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm-6 9c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zm3.1-9H8.9V6c0-1.71 1.39-3.1 3.1-3.1s3.1 1.39 3.1 3.1v2z" />
                              </svg>
                              <input id="login-password" name="password" type={showPassword ? "text" : "password"} autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} placeholder="Enter your password" />
                              <button onClick={() => setShowPassword(!showPassword)} aria-label={showPassword ? "Hide password" : "Show password"} className="toggle-password" type="button">
                                  <svg viewBox="0 0 24 24">
                                      <path
                                          d="M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z" />
                                  </svg>
                              </button>
                          </div>
                      </div>

                      <div className="form-options">
                          <label className="remember-me">
                              <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} />
                              Remember me
                          </label>
                          <button type="button" className="forgot-link" aria-expanded={showHelp} onClick={() => setShowHelp(!showHelp)}>Forgot password?</button>
                      </div>

                      {showHelp && <p className="mb-4 text-sm text-white/80">Contact your hospital administrator for help accessing your account.</p>}
                      {error && <p role="alert" className="login-error">{error}</p>}
                      <button disabled={submitting} className="sign-in-btn" type="submit">
                          {submitting ? 'Signing in…' : 'Sign in to Portal'}
                          <span className="arrow">→</span>
                      </button>
                  </form>

                  <div className="divider">
                      <span>Quick Access</span>
                  </div>

                  <div className="quick-roles">
                      <div className="quick-roles-label">Select a seeded staff role</div>
                      <div className="role-buttons">
                          {QUICK_ROLES.map((role, index) => (
                              <button key={role.email} type="button"
                                className={email.trim().toLowerCase() === role.email ? 'role-btn active' : 'role-btn'}
                                onClick={() => { setEmail(role.email); setPassword(role.pass); }}>
                                  <span className="role-emoji" aria-hidden="true">{['👑', '👔', '📁'][index]}</span>
                                  {role.label}
                              </button>
                          ))}
                      </div>
                  </div>
              </div>
          </div>
      </div>
    </main>
  );
}
