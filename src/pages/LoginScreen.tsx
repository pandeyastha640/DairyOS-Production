import React, { useEffect, useState } from 'react';
import { Role } from '../types/dairy';
import { Milk, ArrowRight, ArrowLeft, UserCheck, AlertCircle, Loader2, Sparkles, ShieldCheck, ShieldPlus, Eye, EyeOff, KeyRound, Copy, Check, Smartphone } from 'lucide-react';
import QRCode from 'qrcode';
import { api } from '../services/api';
import { useDairyERP } from '../context/DairyERPContext';
import { translate } from '../i18n';
import { IS_STATIC_DEMO_MODE } from '../config/demo';

interface LoginScreenProps {
  onLogin: (role: Role) => void;
}

// MFA login steps (2026-12-24): real Admin / Finance Manager accounts
// must enrol MFA on first login and enter a TOTP code on every login.
// Demo (@dairyos.enterprise) accounts are exempt server-side and never
// reach these steps — the demo path below is untouched.
type LoginStep = 'login' | 'mfa-code' | 'mfa-enrol' | 'mfa-enrolled';

export const LoginScreen: React.FC<LoginScreenProps> = ({ onLogin }) => {
  const { language, setLanguage } = useDairyERP();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [step, setStep] = useState<LoginStep>('login');
  // MFA code step (enrolled user): 6-digit TOTP from the authenticator app.
  const [mfaCode, setMfaCode] = useState('');
  const [codeError, setCodeError] = useState<string | null>(null);
  const [codeLoading, setCodeLoading] = useState(false);
  // MFA enrolment step (first login): setup-scoped JWT from login, the
  // secret + otpauth URL from POST /auth/mfa/setup, QR rendered locally.
  const [setupToken, setSetupToken] = useState<string | null>(null);
  const [enrolSecret, setEnrolSecret] = useState('');
  const [enrolQr, setEnrolQr] = useState('');
  const [enrolCode, setEnrolCode] = useState('');
  const [enrolError, setEnrolError] = useState<string | null>(null);
  const [enrolLoading, setEnrolLoading] = useState(false);
  const [setupExpired, setSetupExpired] = useState(false);
  const [secretCopied, setSecretCopied] = useState(false);
  // Phase 3 (tenant-aware login): the tenant this page resolved to
  // (GET /api/v1/tenants/current, public). Display-only — wrong-tenant
  // rejection stays server-side (login returns 401 there), and a failed
  // lookup must never block sign-in, so it is swallowed here.
  const [tenantInfo, setTenantInfo] = useState<{ slug: string; legalName: string } | null>(null);

  useEffect(() => {
    if (IS_STATIC_DEMO_MODE) return;
    let cancelled = false;
    api.tenants.getCurrent()
      .then((res) => {
        if (!cancelled && res.success && res.data) {
          setTenantInfo({ slug: res.data.slug, legalName: res.data.legalName });
        }
      })
      .catch(() => {
        // Tenant display is informational only; sign-in still works and
        // the server resolves (and enforces) the tenant on login.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const demoRoles: { role: Role; label: string; desc: string }[] = [
    { role: 'CEO', label: 'Chief Executive Officer', desc: 'Full corporate performance & control tower' },
    { role: 'Operations Manager', label: 'Operations Manager', desc: 'Central milk pool, collection & processing' },
    { role: 'Procurement Manager', label: 'Procurement Manager', desc: 'Farmers, routes & quality thresholds' },
    { role: 'Finance Manager', label: 'Finance Manager', desc: 'Cost-per-litre decomposition & payables' },
    { role: 'Field Staff', label: 'Field Staff Agent', desc: 'Ultra-fast mobile collection mode' },
  ];

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setErrorMsg(null);

    try {
      // No-throw login: the status + body tell "wrong password" (401)
      // apart from "MFA code required" (401, enrolled user) and "MFA
      // setup required" (403 + mfaSetupToken, first login).
      const { status, body } = await api.auth.loginAttempt(email, password);
      if (status === 200 && body.success && body.user) {
        const session = await api.auth.getMe();
        if (!session.success || !session.user || session.user.id !== body.user.id) {
          throw new Error('The server could not validate the new session. Please try again.');
        }
        onLogin(session.user.role as Role);
        return;
      }
      if (status === 403 && body.mfaSetupRequired && typeof body.mfaSetupToken === 'string') {
        // First login for a real Admin / Finance Manager: enrol MFA with
        // the setup-scoped token (10 min, setup + verify only).
        await startEnrolment(body.mfaSetupToken);
        return;
      }
      if (status === 401 && typeof body.message === 'string' && body.message.includes('MFA code')) {
        // Enrolled user: ask for the 6-digit authenticator code.
        setMfaCode('');
        setCodeError(null);
        setStep('mfa-code');
        return;
      }
      setErrorMsg(body?.message || 'The server did not establish a valid session. Please check your credentials.');
    } catch (err: any) {
      setErrorMsg(err.message || 'Unable to sign in. Check your connection and try again.');
    } finally {
      setLoading(false);
    }
  };

  // Enrolment step 1: call POST /auth/mfa/setup with the setup token,
  // then render the QR code locally (no network, no third party) and
  // show the manual secret. A 401 here means the 10-minute setup token
  // expired — the user starts again from the login form.
  const startEnrolment = async (token: string) => {
    setSetupToken(token);
    setEnrolError(null);
    setSetupExpired(false);
    setEnrolSecret('');
    setEnrolQr('');
    setEnrolCode('');
    try {
      const { status, body } = await api.auth.mfaSetup(token);
      if (status === 200 && body.success && typeof body.secret === 'string' && typeof body.otpauthUrl === 'string') {
        setEnrolSecret(body.secret);
        try {
          const dataUrl = await QRCode.toDataURL(body.otpauthUrl, {
            width: 200,
            margin: 1,
            errorCorrectionLevel: 'M',
            color: { dark: '#2e1f14', light: '#fffdf8' },
          });
          setEnrolQr(dataUrl);
        } catch {
          // QR render failure must never block enrolment — the manual
          // secret below still works in any authenticator app.
          setEnrolQr('');
        }
        setStep('mfa-enrol');
      } else if (status === 401) {
        setSetupExpired(true);
        setErrorMsg('Your MFA setup session expired. Please sign in again to get a fresh setup link.');
      } else {
        setErrorMsg(body?.message || 'MFA setup could not be started. Please sign in again.');
      }
    } catch (err: any) {
      setErrorMsg(err.message || 'MFA setup could not be started. Please sign in again.');
    }
  };

  // Enrolment step 2: verify a 6-digit code against the new secret.
  // On success the server enables MFA — the user then signs in again
  // with password + a fresh TOTP code (per the server flow: the setup
  // token never becomes a session).
  const handleEnrolVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!setupToken || !/^\d{6}$/.test(enrolCode)) {
      setEnrolError('Enter the 6-digit code from your authenticator app.');
      return;
    }
    setEnrolLoading(true);
    setEnrolError(null);
    try {
      const { status, body } = await api.auth.mfaVerify(setupToken, enrolCode);
      if (status === 200 && body.success) {
        setStep('mfa-enrolled');
      } else if (status === 401) {
        // Wrong code (401 "Invalid MFA code") or an expired setup token
        // (401 "Authentication required") — the message tells them apart.
        const msg = typeof body?.message === 'string' ? body.message : '';
        if (msg.includes('Authentication required') || msg.includes('expired')) {
          setSetupExpired(true);
          setEnrolError('Your MFA setup session expired. Please go back and sign in again for a fresh setup link.');
        } else {
          setEnrolError('That code did not match. Check the time on your phone and try the current code.');
        }
      } else {
        setEnrolError(body?.message || 'Could not verify the code. Please try again.');
      }
    } catch (err: any) {
      setEnrolError(err.message || 'Could not verify the code. Please try again.');
    } finally {
      setEnrolLoading(false);
    }
  };

  // MFA code step: resubmit the same email + password with the TOTP code.
  const handleMfaCodeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!/^\d{6}$/.test(mfaCode)) {
      setCodeError('Enter the 6-digit code from your authenticator app.');
      return;
    }
    setCodeLoading(true);
    setCodeError(null);
    try {
      const { status, body } = await api.auth.loginAttempt(email, password, mfaCode);
      if (status === 200 && body.success && body.user) {
        const session = await api.auth.getMe();
        if (!session.success || !session.user || session.user.id !== body.user.id) {
          throw new Error('The server could not validate the new session. Please try again.');
        }
        onLogin(session.user.role as Role);
        return;
      }
      setCodeError('That code did not work. Try the current code from your authenticator app.');
    } catch (err: any) {
      setCodeError(err.message || 'Unable to verify the code. Check your connection and try again.');
    } finally {
      setCodeLoading(false);
    }
  };

  const backToLogin = () => {
    setStep('login');
    setMfaCode('');
    setCodeError(null);
    setEnrolCode('');
    setEnrolError(null);
    setSetupExpired(false);
    setSetupToken(null);
    setPassword('');
  };

  const copySecret = async () => {
    if (!enrolSecret) return;
    try {
      await navigator.clipboard.writeText(enrolSecret);
      setSecretCopied(true);
      window.setTimeout(() => setSecretCopied(false), 2000);
    } catch {
      // Clipboard unavailable (older browser / permission): the secret
      // is still visible as text below, so the user can type it in.
      setSecretCopied(false);
    }
  };

  // Shared 6-digit code field: digits only, paste-friendly, Enter submits.
  const codeInputProps = {
    type: 'text' as const,
    inputMode: 'numeric' as const,
    autoComplete: 'one-time-code',
    maxLength: 6,
    placeholder: '000000',
    onChange: (e: React.ChangeEvent<HTMLInputElement>, set: (v: string) => void) => {
      set(e.target.value.replace(/\D/g, '').slice(0, 6));
    },
  };

  // Browser-only static demo: pick a sample role locally. There is no
  // server call here — the /auth/demo-switch endpoint was removed, and a
  // server session always comes from the email/password login above.
  const handleInstantSwitch = (dr: { role: Role }) => {
    onLogin(dr.role);
  };

  return (
    <div className="min-h-screen bg-[#faf8f5] flex flex-col justify-center items-center p-4 select-none relative overflow-hidden">
      {/* Subtle organic background aura */}
      <div className="absolute -top-32 -left-32 w-96 h-96 bg-sage-200/30 rounded-full blur-3xl pointer-events-none" />
      <div className="absolute -bottom-32 -right-32 w-96 h-96 bg-cream-300/40 rounded-full blur-3xl pointer-events-none" />

      {/* Main Login Container */}
      <div className="relative w-full max-w-md bg-white border border-[#ede8df] rounded-3xl p-7 sm:p-9 shadow-sm text-stone-900">
        {/* Brand Lockup */}
        <div className="text-center mb-6">
          <div className="inline-flex items-center justify-center w-14 h-14 rounded-2xl bg-forest-900 text-cream-100 shadow-xs mb-3.5 border border-forest-950">
            <Milk className="w-7 h-7 text-cream-100" />
          </div>
          <div className="flex items-center justify-center gap-1.5 mb-1">
            <h1 className="text-2xl font-bold tracking-tight text-forest-950 font-sans">
              DairyOS Enterprise
            </h1>
            <span className="w-2 h-2 rounded-full bg-gold-500" />
          </div>
          <p className="text-xs text-stone-500 mt-1 max-w-xs mx-auto leading-relaxed font-sans">
            {language === 'hi'
              ? 'पशुधन, किसान खरीद, शीतलन, प्रसंस्करण और वितरण के लिए एक संचालन प्रणाली।'
              : 'One unified operating system for herd, farmer procurement, chilling, processing and commercial distribution.'}
          </p>
          {/* Tenant this login is for (Phase 3). The legal name and slug
              come from the server; on a named tenant the subtitle says
              which company this login is for. */}
          {tenantInfo && (
            <p className="text-xs text-stone-500 mt-1 max-w-xs mx-auto leading-relaxed font-sans">
              {tenantInfo.slug === 'default'
                ? `${tenantInfo.legalName} · ${tenantInfo.slug}`
                : `Signing in to ${tenantInfo.legalName} (${tenantInfo.slug})`}
            </p>
          )}
        </div>

        <div className="mb-4 flex justify-end">
          <button
            type="button"
            onClick={() => setLanguage(language === 'en' ? 'hi' : 'en')}
            className="rounded-lg border border-[#ede8df] bg-cream-50 px-3 py-2 text-xs font-semibold text-forest-900 hover:bg-sage-50"
            aria-label="Switch language / भाषा बदलें"
          >
            English | हिन्दी
          </button>
        </div>

        {/* Session Status */}
        <div className="mb-5 p-3 bg-cream-50/80 rounded-xl border border-[#ede8df] flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs font-mono text-stone-600">
          <span className="flex items-center gap-1.5 text-forest-900 font-semibold">
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>{IS_STATIC_DEMO_MODE ? (language === 'hi' ? 'डेमो एक्सेस — कोई सर्वर सत्र नहीं' : 'DEMO ACCESS — NO SERVER SESSION') : 'SERVER-VERIFIED SIGN-IN'}</span>
          </span>
          <span className="text-stone-400">{IS_STATIC_DEMO_MODE ? 'SAMPLE DATA' : 'SESSION REQUIRED'}</span>
        </div>

        {errorMsg && (
          <div className="mb-4 p-3.5 bg-rose-50 border border-rose-200 text-rose-700 rounded-xl text-xs flex items-center gap-2 font-sans">
            <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
            <span>{errorMsg}</span>
          </div>
        )}

        {IS_STATIC_DEMO_MODE && (
          <div className="mb-4 rounded-xl border border-[#c59b27]/40 bg-[#fff8df] p-3 text-xs leading-relaxed text-[#382b08]">
            <strong className="block">{language === 'hi' ? 'डेमो मोड — नमूना डेटा' : 'Demo Mode — Sample Data'}</strong>
            <span>{language === 'hi'
              ? 'यह केवल ब्राउज़र में चलने वाला प्रदर्शन है। कोई सर्वर लॉगिन या वास्तविक डेटा उपयोग नहीं होता।'
              : 'Choose a sample role to explore the browser-only demonstration. This does not create an authenticated server session.'}</span>
          </div>
        )}

        {/* Standard Form — step 'login' */}
        {!IS_STATIC_DEMO_MODE && step === 'login' && <>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-semibold text-stone-700 mb-1 font-sans">
              {translate(language, 'Enterprise Email')}
            </label>
            <input
              required
              autoComplete="username"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="w-full bg-[#fdfcfb] border border-[#ede8df] focus:border-forest-600 focus:bg-white rounded-xl px-3.5 py-2.5 text-xs text-forest-950 outline-none transition-all font-mono"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-stone-700 mb-1 font-sans">
              {translate(language, 'Security Credential')}
            </label>
            <div className="relative">
              <input
                required
                autoComplete="current-password"
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full bg-[#fdfcfb] border border-[#ede8df] focus:border-forest-600 focus:bg-white rounded-xl px-3.5 py-2.5 pr-10 text-xs text-forest-950 outline-none transition-all font-mono"
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                title={showPassword ? 'Hide password' : 'Show password'}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 rounded-lg text-stone-400 hover:text-forest-800 hover:bg-cream-100 transition-colors cursor-pointer"
              >
                {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          <button
            type="submit"
            disabled={loading}
            className="w-full py-3 bg-forest-900 hover:bg-forest-800 disabled:opacity-50 text-white font-bold rounded-xl text-xs shadow-xs transition-all flex items-center justify-center gap-2 cursor-pointer mt-1"
          >
            {loading ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin text-cream-200" />
                <span>{translate(language, 'Authenticating JWT Session...')}</span>
              </>
            ) : (
              <>
                <span>{translate(language, 'Sign In to DairyOS')}</span>
                <ArrowRight className="w-4 h-4 text-cream-200" />
              </>
            )}
          </button>
        </form>
        </>}

        {/* MFA code step — enrolled user: 6-digit authenticator code. */}
        {!IS_STATIC_DEMO_MODE && step === 'mfa-code' && <>
        <div className="mb-4 rounded-xl border border-[#c59b27]/40 bg-[#fff8df] p-3.5 text-xs leading-relaxed text-[#382b08]">
          <strong className="flex items-center gap-1.5"><ShieldCheck className="w-4 h-4 text-forest-800" /> Two-step verification</strong>
          <span>Your password is correct. Enter the 6-digit code from your authenticator app for <strong>{email}</strong>.</span>
        </div>
        <form onSubmit={handleMfaCodeSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-semibold text-stone-700 mb-1 font-sans">
              Authenticator code
            </label>
            <input
              {...codeInputProps}
              value={mfaCode}
              onChange={(e) => codeInputProps.onChange(e, setMfaCode)}
              autoFocus
              className="w-full bg-[#fdfcfb] border border-[#ede8df] focus:border-[#c59b27] focus:bg-white rounded-xl px-3.5 py-3 text-center text-xl tracking-[0.4em] text-forest-950 outline-none transition-all font-mono"
            />
          </div>
          {codeError && (
            <div className="p-3.5 bg-rose-50 border border-rose-200 text-rose-700 rounded-xl text-xs flex items-center gap-2 font-sans">
              <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
              <span>{codeError}</span>
            </div>
          )}
          <button
            type="submit"
            disabled={codeLoading || mfaCode.length !== 6}
            className="w-full py-3 bg-forest-900 hover:bg-forest-800 disabled:opacity-50 text-white font-bold rounded-xl text-xs shadow-xs transition-all flex items-center justify-center gap-2 cursor-pointer mt-1"
          >
            {codeLoading ? (
              <><Loader2 className="w-4 h-4 animate-spin text-cream-200" /><span>Verifying code...</span></>
            ) : (
              <><KeyRound className="w-4 h-4 text-cream-200" /><span>Verify &amp; sign in</span></>
            )}
          </button>
          <button
            type="button"
            onClick={backToLogin}
            className="w-full py-2 text-xs font-semibold text-forest-800 hover:text-forest-950 flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" /> Back to sign-in
          </button>
        </form>
        </>}

        {/* MFA enrolment step — first login: QR + manual secret + verify. */}
        {!IS_STATIC_DEMO_MODE && step === 'mfa-enrol' && <>
        <div className="mb-4 rounded-xl border border-[#c59b27]/40 bg-[#fff8df] p-3.5 text-xs leading-relaxed text-[#382b08]">
          <strong className="flex items-center gap-1.5"><ShieldPlus className="w-4 h-4 text-forest-800" /> Set up two-step verification</strong>
          <span>Your role needs MFA. Scan the code with Google Authenticator, Authy or any TOTP app — or type the secret in by hand. The setup link expires in 10 minutes.</span>
        </div>
        {enrolQr ? (
          <div className="flex justify-center mb-4">
            <img src={enrolQr} alt="QR code to add DairyOS to your authenticator app" className="w-48 h-48 rounded-xl border border-[#ede8df] bg-[#fffdf8] p-2" />
          </div>
        ) : (
          <p className="mb-4 text-center text-xs text-stone-600 font-sans">QR code could not be drawn — use the secret below instead.</p>
        )}
        <div className="mb-4">
          <label className="block text-xs font-semibold text-stone-700 mb-1 font-sans">
            Manual secret (if you cannot scan)
          </label>
          <div className="flex items-center gap-2">
            <code className="flex-1 min-w-0 bg-[#fdfcfb] border border-[#ede8df] rounded-xl px-3 py-2.5 text-xs text-forest-950 font-mono break-all select-all">{enrolSecret || '…'}</code>
            <button
              type="button"
              onClick={copySecret}
              disabled={!enrolSecret}
              aria-label="Copy secret"
              title="Copy secret"
              className="shrink-0 p-2.5 rounded-xl border border-[#ede8df] bg-cream-50 text-forest-800 hover:bg-cream-100 disabled:opacity-50 transition-colors cursor-pointer"
            >
              {secretCopied ? <Check className="w-4 h-4 text-forest-700" /> : <Copy className="w-4 h-4" />}
            </button>
          </div>
          {secretCopied && <p className="mt-1 text-[11px] text-forest-700 font-sans">Secret copied.</p>}
        </div>
        <form onSubmit={handleEnrolVerify} className="space-y-4">
          <div>
            <label className="block text-xs font-semibold text-stone-700 mb-1 font-sans">
              <span className="inline-flex items-center gap-1.5"><Smartphone className="w-3.5 h-3.5" /> Code from your authenticator app</span>
            </label>
            <input
              {...codeInputProps}
              value={enrolCode}
              onChange={(e) => codeInputProps.onChange(e, setEnrolCode)}
              autoFocus
              className="w-full bg-[#fdfcfb] border border-[#ede8df] focus:border-[#c59b27] focus:bg-white rounded-xl px-3.5 py-3 text-center text-xl tracking-[0.4em] text-forest-950 outline-none transition-all font-mono"
            />
          </div>
          {enrolError && (
            <div className="p-3.5 bg-rose-50 border border-rose-200 text-rose-700 rounded-xl text-xs flex items-center gap-2 font-sans">
              <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
              <span>{enrolError}</span>
            </div>
          )}
          <button
            type="submit"
            disabled={enrolLoading || enrolCode.length !== 6}
            className="w-full py-3 bg-forest-900 hover:bg-forest-800 disabled:opacity-50 text-white font-bold rounded-xl text-xs shadow-xs transition-all flex items-center justify-center gap-2 cursor-pointer mt-1"
          >
            {enrolLoading ? (
              <><Loader2 className="w-4 h-4 animate-spin text-cream-200" /><span>Verifying code...</span></>
            ) : (
              <><ShieldCheck className="w-4 h-4 text-cream-200" /><span>Verify &amp; enable MFA</span></>
            )}
          </button>
          <button
            type="button"
            onClick={backToLogin}
            className="w-full py-2 text-xs font-semibold text-forest-800 hover:text-forest-950 flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" /> {setupExpired ? 'Start again from sign-in' : 'Back to sign-in'}
          </button>
        </form>
        </>}

        {/* MFA enrolled — sign in again with password + fresh TOTP code. */}
        {!IS_STATIC_DEMO_MODE && step === 'mfa-enrolled' && <>
        <div className="mb-4 rounded-xl border border-[#c59b27]/40 bg-[#fff8df] p-4 text-xs leading-relaxed text-[#382b08]">
          <strong className="flex items-center gap-1.5"><ShieldCheck className="w-4 h-4 text-forest-800" /> Two-step verification is on</strong>
          <span className="block mt-1">MFA is now enabled for <strong>{email}</strong>. Sign in again with your password and the current 6-digit code from your authenticator app.</span>
        </div>
        <button
          type="button"
          onClick={backToLogin}
          className="w-full py-3 bg-forest-900 hover:bg-forest-800 text-white font-bold rounded-xl text-xs shadow-xs transition-all flex items-center justify-center gap-2 cursor-pointer"
        >
          <span>Back to sign-in</span>
          <ArrowRight className="w-4 h-4 text-cream-200" />
        </button>
        </>}

        {/* Farmers without a login: public forms (D6 portal access, R2 registration). */}
        {!IS_STATIC_DEMO_MODE && step === 'login' && (
          <p className="mt-4 text-center text-[11px] text-stone-500 font-sans leading-relaxed">
            A milk producer without a login?{' '}
            <a href="/#/farmer-portal-access" className="font-semibold text-forest-800 underline underline-offset-2">Request farmer portal access</a>
            {' '}·{' '}
            <a href="/#/farmer-register" className="font-semibold text-forest-800 underline underline-offset-2">Register as a milk producer</a>
          </p>
        )}

        {/* Browser-only static demo role picker. The server-backed demo
            sign-in was removed with POST /auth/demo-switch; this section
            only renders in the static demo (no server) and never calls
            the API. */}
        {IS_STATIC_DEMO_MODE && (
        <div className="mt-6 pt-5 border-t border-[#ede8df]">
          <div className="text-[11px] font-mono uppercase tracking-wider text-stone-500 mb-2.5 flex items-center gap-1.5 font-semibold">
            <UserCheck className="w-3.5 h-3.5 text-forest-700" />
            <span>{language === 'hi' ? 'डेमो भूमिका चुनें' : 'Choose a Demo Role'}</span>
          </div>

          <div className="space-y-2">
            {demoRoles.map((dr) => (
              <button
                key={dr.role}
                onClick={() => handleInstantSwitch(dr)}
                disabled={loading}
                className="w-full text-left p-3 rounded-xl bg-cream-50/60 hover:bg-cream-100/70 border border-[#ede8df] hover:border-forest-300 transition-all flex items-center justify-between text-xs group cursor-pointer disabled:opacity-50 shadow-2xs"
              >
                <div>
                  <div className="font-bold text-forest-950 group-hover:text-forest-900 font-sans">
                    {dr.label}
                  </div>
                  <div className="text-[11px] text-stone-500 font-sans mt-0.5">{dr.desc}</div>
                </div>
                <ArrowRight className="w-4 h-4 text-stone-400 group-hover:text-forest-800 shrink-0 transition-transform group-hover:translate-x-0.5" />
              </button>
            ))}
          </div>
        </div>
        )}
      </div>

      <div className="mt-5 text-center text-xs text-stone-500 font-mono">
        {IS_STATIC_DEMO_MODE ? 'DairyOS · browser-only sample demonstration' : 'DairyOS Enterprise v3.2 &bull; FSSAI Grade A Dairy Infrastructure'}
      </div>
    </div>
  );
};

export default LoginScreen;
