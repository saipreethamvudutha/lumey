import { useState } from 'react';
import { Mail, Lock, Eye, EyeOff, AlertCircle, ShieldCheck, GitBranch, Cpu } from 'lucide-react';
import { useAuth } from '@/hooks/useAuth';
import { Button } from '@/components/ui';
import { LumeyMark } from '@/components/brand';
import { cn } from '@/lib/cn';

export function LoginPage() {
  const { login } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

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
        <div className="flex items-center gap-2.5">
          <LumeyMark size={34} />
          <span className="flex flex-col leading-none">
            <span className="text-[19px] font-semibold tracking-[-0.01em] text-content">Lumey</span>
            <span className="text-[11px] font-medium text-content-muted">by <span className="text-accent">Exargen</span></span>
          </span>
        </div>

        <div className="max-w-md">
          <h2 className="font-display text-[46px] leading-[1.05] text-content">
            AI operations.<br />Autonomous delivery.<br />
            <span className="text-accent">Sovereign by design.</span>
          </h2>
          <p className="mt-5 text-[15px] leading-relaxed text-content-secondary">
            Plan, build, verify, and ship with governed AI agents — on your models,
            in your workspaces, under your approvals.
          </p>
          <ul className="mt-8 space-y-3">
            {[
              { icon: ShieldCheck, text: 'Human approvals, tamper-evident receipts, and full audit trails' },
              { icon: GitBranch, text: 'GitHub & SDLC transparency — every commit, PR, and check' },
              { icon: Cpu, text: 'Local, self-hosted, or frontier models — routed sovereign-first' },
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

        <p className="text-xs text-content-muted">© {new Date().getFullYear()} Exargen · Secured & operated by Exargen</p>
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
              placeholder="you@lumey.in"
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
                  className="p-1 rounded text-gray-400 hover:text-gray-600 dark:text-obsidian-faded dark:hover:text-obsidian-fg transition-colors"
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
  return (
    <div>
      <label className="block text-[11px] font-medium uppercase tracking-[0.08em] text-gray-500 dark:text-obsidian-muted mb-1.5">
        {label}
      </label>
      <div className={cn(
        'group flex items-center gap-2 px-3 h-10 rounded-lg transition-colors',
        'bg-white border border-gray-200 hover:border-gray-300',
        'dark:bg-obsidian-raised dark:border-obsidian-border dark:hover:border-obsidian-border-strong',
        'focus-within:border-brand-500 dark:focus-within:border-brand-400',
      )}>
        <span className="text-gray-400 dark:text-obsidian-faded shrink-0 group-focus-within:text-brand-500 dark:group-focus-within:text-brand-400 transition-colors">
          {icon}
        </span>
        <input
          type={type}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          required={required}
          placeholder={placeholder}
          autoComplete={autoComplete}
          className="flex-1 bg-transparent border-0 outline-none text-sm text-gray-900 dark:text-obsidian-fg placeholder:text-gray-400 dark:placeholder:text-obsidian-faded p-0 focus:ring-0"
          style={{ boxShadow: 'none' }}
        />
        {trailing}
      </div>
    </div>
  );
}
