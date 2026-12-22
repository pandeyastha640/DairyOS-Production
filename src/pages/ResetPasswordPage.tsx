import React, { useState } from 'react';
import { CheckCircle2, AlertCircle, Loader2, Milk, ArrowLeft, Lock } from 'lucide-react';

interface ResetPasswordPageProps {
  /** Reset token from the emailed link (query string). Empty when the link is missing/invalid. */
  token: string;
  /** Return to the sign-in screen. */
  onBackToSignIn?: () => void;
}

/**
 * Public password-reset page (no sign-in required).
 *
 * Reached from the emailed reset link: /reset-password?token=… or
 * #/reset-password?token=… (see src/App.tsx). It POSTs { token, newPassword }
 * to /api/v1/auth/reset-password. The token is single-use, 1-hour expiry;
 * the server never returns the token, and this page never logs it.
 * See docs/EMAIL.md.
 */
export const ResetPasswordPage: React.FC<ResetPasswordPageProps> = ({ token, onBackToSignIn }) => {
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newPassword.length < 8) {
      setError('The new password must be at least 8 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('The two passwords do not match.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch('/api/v1/auth/reset-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ token, newPassword }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.success) {
        throw new Error(body?.message || 'Could not reset the password. The link may have expired — request a new one from the sign-in screen.');
      }
      setDone(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not reset the password.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#faf8f5] flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white rounded-2xl border border-[#ede8df] shadow-sm p-6 space-y-5">
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#1b4332] text-white">
            <Milk className="h-5 w-5" />
          </span>
          <div>
            <h1 className="text-lg font-bold text-stone-900">Reset your password</h1>
            <p className="text-xs text-stone-500">DairyOS Enterprise ERP</p>
          </div>
        </div>

        {!token ? (
          <div role="alert" className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>This reset link is missing its token. Use the full link from the reset email, or request a new one from the sign-in screen.</span>
          </div>
        ) : done ? (
          <div className="space-y-4">
            <div role="status" className="flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
              <span>Password reset. Sign in with your new password. Your other sessions were signed out.</span>
            </div>
            <button
              type="button"
              onClick={onBackToSignIn}
              className="w-full min-h-10 rounded-lg bg-[#1b4332] px-4 font-semibold text-white cursor-pointer"
            >
              Back to sign-in
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label htmlFor="reset-new-password" className="block text-xs font-semibold text-stone-700 mb-1">
                New password
              </label>
              <div className="flex items-center gap-2 rounded-lg border border-stone-300 px-3">
                <Lock className="h-4 w-4 text-stone-400 shrink-0" />
                <input
                  id="reset-new-password"
                  type="password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  autoComplete="new-password"
                  minLength={8}
                  required
                  className="w-full min-h-10 outline-none text-sm"
                  placeholder="At least 8 characters"
                />
              </div>
            </div>
            <div>
              <label htmlFor="reset-confirm-password" className="block text-xs font-semibold text-stone-700 mb-1">
                Confirm new password
              </label>
              <div className="flex items-center gap-2 rounded-lg border border-stone-300 px-3">
                <Lock className="h-4 w-4 text-stone-400 shrink-0" />
                <input
                  id="reset-confirm-password"
                  type="password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  autoComplete="new-password"
                  minLength={8}
                  required
                  className="w-full min-h-10 outline-none text-sm"
                  placeholder="Repeat the new password"
                />
              </div>
            </div>
            {error && (
              <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-2.5 text-xs text-rose-800">
                {error}
              </p>
            )}
            <button
              type="submit"
              disabled={submitting}
              className="w-full min-h-10 rounded-lg bg-[#1b4332] px-4 font-semibold text-white cursor-pointer disabled:opacity-50 flex items-center justify-center gap-2"
            >
              {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
              {submitting ? 'Resetting…' : 'Reset password'}
            </button>
          </form>
        )}

        {onBackToSignIn && !done && (
          <button
            type="button"
            onClick={onBackToSignIn}
            className="flex items-center gap-1 text-xs font-semibold text-stone-600 hover:text-stone-900 cursor-pointer"
          >
            <ArrowLeft className="h-3.5 w-3.5" /> Back to sign-in
          </button>
        )}
      </div>
    </div>
  );
};
