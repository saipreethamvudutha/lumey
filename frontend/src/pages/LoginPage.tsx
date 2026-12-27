import { Lumey } from '@/components/crew/Lumey';
import { useId, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Mail, Lock, Eye, EyeOff, AlertCircle, ShieldCheck, GitBranch, Cpu, KeyRound } from 'lucide-react';
import { useAuth } from '@/hooks/useAuth';
import { useSsoDiscover } from '@/hooks/useSso';
import { ssoStartUrl } from '@/api/sso';
import { Button } from '@/components/ui';
import { LumeyMark, LumeyLockup } from '@/components/brand';
import { cn } from '@/lib/cn';

export function LoginPage() {
  const { login } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  // SSO (PR2). The callback bounces here with ?sso=success (the boot refresh
  // then picks up the cookie session and RoleRedirect takes over) or
  // ?sso=error (details live in server logs only).
  const [searchParams] = useSearchParams();
  const ssoResult = searchParams.get('sso');
  const ssoDiscover = useSsoDiscover();

  const handleSso = async () => {
    setError('');
    if (!email.trim() || !email.includes('@')) {
      setError('Enter your work email first — SSO is routed by its domain.');
      return;
    }
    try {
      const provider = await ssoDiscover.mutateAsync(email.trim());
      if (!provider) {
        setError('No SSO provider is configured for this email domain.');
        return;
      }
      // Top-level navigation: the backend 302s to the identity provider.
      window.location.href = ssoStartUrl(provider.id);
    } catch {
      setError('SSO discovery failed. Try again or use your password.');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      await login(email, password);
    } catch (err: any) {
      setError(err.response?.data?.error?.message || 'Login failed');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="relative min-h-screen grid lg:grid-cols-2 bg-app overflow-hidden">
      {/* Ambient cobalt aurora across the whole page. */}
      <div className="brand-aurora pointer-events-none absolute inset-0" />

      {/* ── Left: brand narrative (desktop) ─────────────────────────────── */}
      <div className="relative hidden lg:flex flex-col justify-between px-14 py-12 border-r border-line/70">
        <LumeyLockup markSize={34} />

        <div className="max-w-md">
          <div className="mb-6 flex gap-1" aria-hidden>
            {[['bloop', '#5b8def'], ['byte', '#8b5cf6'], ['glitch', '#f28c28'], ['bonk', '#e0565b'], ['dotty', '#d9a92f']].map(([c, color]) => <Lumey key={c} character={c} color={color} name={c} size={84} decorative />)}
          </div>
          <h2 className="font-display text-[46px] leading-[1.05] text-content">
            Your own engineering team,<br />
            <span className="text-accent">on your own computer.</span>
          </h2>
          <p className="mt-5 text-[15px] leading-relaxed text-content-secondary">
            Give the team a goal. They plan it, build it, test it and review each
            other&apos;s work. Nothing is kept until you accept it.
          </p>
          <ul className="mt-8 space-y-3">
            {[
              { icon: ShieldCheck, text: 'You approve what matters, and every action is recorded' },
              { icon: GitBranch, text: 'Real git: see every commit, test result and review' },
              { icon: Cpu, text: 'Runs on models on this computer. Paid ones only if you connect them' },
            ].map(({ icon: Icon, text }) => (
              <li key={text} className="flex items-start gap-3 text-[13.5px] text-content-secondary">
                <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-accent-soft text-accent">
                  <Icon size={14} />
                </span>
                {text}
              </li>
            ))}
          </ul>
        </div>

        <p className="text-xs text-content-muted">Lumey · Created by Sai Preetham Vudutha</p>
      </div>

      {/* ── Right: sign-in ──────────────────────────────────────────────── */}
      <div className="relative flex items-center justify-center px-4 py-10">
      <div className="relative w-full max-w-md animate-fade-in-up">
        {/* Compact brand header (mobile shows the mark; desktop leans on the left panel) */}
        <div className="mb-7 text-center lg:text-left">
          <div className="mb-5 inline-flex lg:hidden">
            <LumeyMark size={40} />
          </div>
          <h1 className="text-[26px] font-semibold tracking-tight text-content">
            Welcome back
          </h1>
          <p className="mt-1.5 text-sm text-content-secondary">
            Sign in to your Lumey workspace
          </p>
        </div>

        {/* Card */}
        <div className={cn(
          'rounded-2xl p-7',
          'bg-surface border border-line',
          'shadow-lift dark:shadow-pop-dark',
        )}>
          <form onSubmit={handleSubmit} className="space-y-4">
            {ssoResult === 'success' && (
              <div
                role="status"
                className={cn(
                  'flex items-start gap-2.5 rounded-lg px-3.5 py-3 text-sm animate-fade-in',
                  'bg-brand-50 border border-brand-200 text-brand-700',
                  'dark:bg-brand-500/[0.08] dark:border-brand-500/30 dark:text-brand-300',
                )}
              >
                <ShieldCheck size={16} className="mt-0.5 shrink-0" />
                <span className="leading-snug">Signed in with SSO — taking you in…</span>
              </div>
            )}
            {ssoResult === 'error' && !error && (
              <div
                role="alert"
                className={cn(
                  'flex items-start gap-2.5 rounded-lg px-3.5 py-3 text-sm animate-fade-in',
                  'bg-rose-50 border border-rose-200 text-rose-700',
                  'dark:bg-rose-500/[0.08] dark:border-rose-500/30 dark:text-rose-300',
                )}
              >
                <AlertCircle size={16} className="mt-0.5 shrink-0" />
                <span className="leading-snug">SSO sign-in didn't complete. Try again, or use your password.</span>
              </div>
            )}
            {error && (
              <div
                role="alert"
                className={cn(
                  'flex items-start gap-2.5 rounded-lg px-3.5 py-3 text-sm animate-fade-in',
                  'bg-rose-50 border border-rose-200 text-rose-700',
                  'dark:bg-rose-500/[0.08] dark:border-rose-500/30 dark:text-rose-300',
                )}
              >
                <AlertCircle size={16} className="mt-0.5 shrink-0" />
                <span className="leading-snug">{error}</span>
              </div>
            )}

            <Field
              label="Email"
              icon={<Mail size={15} />}
              type="email"
              value={email}
              onChange={setEmail}
              placeholder="you@example.com"
              autoComplete="email"
              required
            />

            <Field
              label="Password"
              icon={<Lock size={15} />}
              type={showPassword ? 'text' : 'password'}
              value={password}
              onChange={setPassword}
              placeholder="Enter your password"
              autoComplete="current-password"
              required
              trailing={
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  className="p-1 rounded text-content-muted hover:text-content-muted dark:hover:text-content transition-colors"
                  tabIndex={-1}
                  title={showPassword ? 'Hide password' : 'Show password'}
                >
                  {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              }
            />

            <Button type="submit" loading={loading} fullWidth size="lg" className="mt-2">
              {loading ? 'Signing in…' : 'Sign In'}
            </Button>

            {/* SSO (PR2): routed by the email's domain — type it above first. */}
            <div className="relative py-1" aria-hidden>
              <div className="absolute inset-0 flex items-center"><span className="w-full border-t border-line" /></div>
              <div className="relative flex justify-center">
                <span className="bg-surface px-2 text-[11px] uppercase tracking-wide text-content-muted">or</span>
              </div>
            </div>
            <Button
              type="button"
              variant="secondary"
              fullWidth
              size="lg"
              loading={ssoDiscover.isPending}
              leadingIcon={<KeyRound size={15} />}
              onClick={() => void handleSso()}
            >
              Continue with SSO
            </Button>
          </form>
        </div>

        {/* Footer */}
        <p className="mt-6 text-center text-xs text-content-muted">
          Trouble signing in? Contact your workspace admin.
        </p>
      </div>
      </div>
    </div>
  );
}

// ─── Reusable input field with leading icon + optional trailing slot ───

interface FieldProps {
  label: string;
  icon: React.ReactNode;
  type: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  autoComplete?: string;
  required?: boolean;
  trailing?: React.ReactNode;
}

function Field({ label, icon, type, value, onChange, placeholder, autoComplete, required, trailing }: FieldProps) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="block text-[11px] font-medium uppercase tracking-[0.08em] text-content-secondary mb-1.5">
        {label}
      </label>
      <div className={cn(
        'group flex items-center gap-2 px-3 h-10 rounded-lg transition-colors',
        'bg-surface border border-line hover:border-line-strong',
        'dark:bg-surface-raised dark:hover:border-line-strong',
        'focus-within:border-brand-500 dark:focus-within:border-brand-400',
      )}>
        <span className="text-content-muted shrink-0 group-focus-within:text-brand-500 dark:group-focus-within:text-brand-400 transition-colors">
          {icon}
        </span>
        <input
          id={id}
          type={type}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          required={required}
          placeholder={placeholder}
          autoComplete={autoComplete}
          className="flex-1 bg-transparent border-0 outline-none text-sm text-content placeholder:text-content-muted p-0 focus:ring-0"
          style={{ boxShadow: 'none' }}
        />
        {trailing}
      </div>
    </div>
  );
}
