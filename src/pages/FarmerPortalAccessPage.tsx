import React, { useEffect, useState } from 'react';
import { CheckCircle2, AlertCircle, Loader2, Milk, ArrowLeft } from 'lucide-react';

interface FarmerPortalAccessPageProps {
  /** Return to the sign-in screen. */
  onBackToSignIn?: () => void;
}

interface ConsentDoc {
  version: string;
  text: string;
}

/**
 * Public farmer portal-access request (no sign-in required) — D6.
 *
 * For an EXISTING farmer only: the farmer proves identity with their
 * farmer code + the phone number on their farmer record, gives explicit
 * consent, and supplies the email the portal login will use. The consent
 * text is fetched from GET /api/v1/farmer/portal-access/consent — the
 * server is the single source of truth — and submitted back verbatim
 * with consent=true and the fetched version. The server refuses any
 * submission whose version/text differs, so what the farmer agreed to is
 * exactly what is stored. Nothing here creates a login: an administrator
 * reviews the request first, and approval creates the portal account
 * with NO password — the farmer sets it via the password-reset link
 * (see docs/PORTAL_ACCESS.md).
 */
export const FarmerPortalAccessPage: React.FC<FarmerPortalAccessPageProps> = ({ onBackToSignIn }) => {
  const [consentDoc, setConsentDoc] = useState<ConsentDoc | null>(null);
  const [consentLoading, setConsentLoading] = useState(true);
  const [consentError, setConsentError] = useState<string | null>(null);

  const [farmerCode, setFarmerCode] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [consent, setConsent] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    let active = true;
    fetch('/api/v1/farmer/portal-access/consent', { credentials: 'same-origin' })
      .then(async (res) => {
        if (!res.ok) throw new Error('Could not load the portal-access form.');
        const body = await res.json();
        if (!active) return;
        if (!body?.data?.version || !body?.data?.text) throw new Error('The portal-access form is incomplete.');
        setConsentDoc({ version: body.data.version, text: body.data.text });
      })
      .catch((err) => {
        if (active) setConsentError(err instanceof Error ? err.message : 'Could not load the portal-access form.');
      })
      .finally(() => {
        if (active) setConsentLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!consentDoc) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await fetch('/api/v1/farmer/portal-access/request', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          farmerCode: farmerCode.trim(),
          phone: phone.trim(),
          email: email.trim(),
          consent,
          consentVersion: consentDoc.version,
          consentText: consentDoc.text,
        }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(body?.message || 'Portal-access request could not be submitted. Please retry.');
      }
      setSubmitted(true);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Portal-access request could not be submitted. Please retry.');
    } finally {
      setSubmitting(false);
    }
  };

  const portalAccessUrl = `${window.location.origin}/#/farmer-portal-access`;

  return (
    <div className="min-h-screen bg-[#faf8f5] text-stone-900 flex items-center justify-center p-4">
      <div className="w-full max-w-xl bg-white border border-[#ede8df] rounded-3xl shadow-sm p-6 sm:p-8 space-y-5">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-2xl bg-forest-900 text-white flex items-center justify-center">
            <Milk className="w-5 h-5" />
          </div>
          <div>
            <h1 className="text-lg font-bold text-forest-950 font-sans">Request Farmer Portal Access</h1>
            <p className="text-xs text-stone-500 font-sans">DairyOS · Portal access for existing farmers</p>
          </div>
        </div>

        {submitted ? (
          <div role="status" className="space-y-4 text-center py-4">
            <CheckCircle2 className="w-12 h-12 text-emerald-700 mx-auto" />
            <h2 className="text-base font-bold text-forest-950 font-sans">Request received</h2>
            <p className="text-sm text-stone-600 font-sans leading-relaxed">
              Thank you. Your portal-access request for farmer {farmerCode.trim().toUpperCase()} is
              pending review by an administrator. We will contact you on {phone.trim()} once it
              is reviewed. No login account has been created yet — after approval you will set
              your own password through the password-reset link sent to {email.trim()}.
            </p>
            {onBackToSignIn && (
              <button
                type="button"
                onClick={onBackToSignIn}
                className="px-4 py-2 bg-forest-800 hover:bg-forest-900 text-white rounded-xl text-xs font-semibold cursor-pointer"
              >
                Back to Sign In
              </button>
            )}
          </div>
        ) : (
          <>
            <p className="text-xs text-stone-600 font-sans leading-relaxed">
              Already enrolled as a milk producer? Request a portal login below. An administrator
              reviews every request before a login is created — this form does not create a login
              by itself. If you are not enrolled yet, use the farmer self-registration form
              instead.
            </p>

            {consentLoading && (
              <div className="flex items-center gap-2 text-xs text-stone-500 font-sans">
                <Loader2 className="w-4 h-4 animate-spin" /> Loading the portal-access form…
              </div>
            )}

            {consentError && (
              <div role="alert" className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{consentError} Please check your connection and reload the page.</span>
              </div>
            )}

            {consentDoc && (
              <form onSubmit={handleSubmit} className="space-y-4">
                {submitError && (
                  <div role="alert" className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>{submitError}</span>
                  </div>
                )}

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-stone-700 mb-1.5">Farmer Code</label>
                    <input
                      type="text"
                      required
                      maxLength={20}
                      placeholder="e.g. FARM-017"
                      value={farmerCode}
                      onChange={(e) => setFarmerCode(e.target.value)}
                      className="w-full bg-[#faf8f5] border border-[#ede8df] rounded-xl px-3.5 py-2 text-xs text-stone-900 outline-none focus:border-forest-600 focus:bg-white"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-stone-700 mb-1.5">Mobile Number</label>
                    <input
                      type="tel"
                      required
                      inputMode="tel"
                      placeholder="10-digit mobile on record"
                      value={phone}
                      onChange={(e) => setPhone(e.target.value)}
                      className="w-full bg-[#faf8f5] border border-[#ede8df] rounded-xl px-3.5 py-2 text-xs text-stone-900 outline-none focus:border-forest-600 focus:bg-white"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-stone-700 mb-1.5">Email for the Portal Login</label>
                  <input
                    type="email"
                    required
                    maxLength={254}
                    placeholder="you@example.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="w-full bg-[#faf8f5] border border-[#ede8df] rounded-xl px-3.5 py-2 text-xs text-stone-900 outline-none focus:border-forest-600 focus:bg-white"
                  />
                  <p className="text-[11px] text-stone-500 font-sans mt-1.5 leading-relaxed">
                    After approval you will set your own password through the password-reset link
                    sent to this address. No password is set for you.
                  </p>
                </div>

                <div className="rounded-2xl border border-[#ede8df] bg-cream-50/70 p-4 space-y-3">
                  <div className="text-xs font-bold text-forest-950 font-sans">
                    Consent <span className="font-mono font-normal text-stone-500">(version {consentDoc.version})</span>
                  </div>
                  <p className="text-xs text-stone-600 font-sans leading-relaxed">{consentDoc.text}</p>
                  <label className="flex items-start gap-2 text-xs font-sans text-stone-800 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={consent}
                      onChange={(e) => setConsent(e.target.checked)}
                      className="mt-0.5 h-4 w-4 accent-emerald-800"
                    />
                    <span>I have read the statement above and I consent.</span>
                  </label>
                </div>

                <div className="flex items-center justify-between gap-3 pt-1">
                  {onBackToSignIn ? (
                    <button
                      type="button"
                      onClick={onBackToSignIn}
                      className="px-3 py-2 text-xs text-stone-600 hover:text-stone-900 font-medium flex items-center gap-1 cursor-pointer"
                    >
                      <ArrowLeft className="w-3.5 h-3.5" /> Back to Sign In
                    </button>
                  ) : (
                    <span className="text-[11px] text-stone-400 font-mono break-all">{portalAccessUrl}</span>
                  )}
                  <button
                    type="submit"
                    disabled={submitting || !consent}
                    className="px-5 py-2.5 bg-forest-800 hover:bg-forest-900 disabled:opacity-50 text-white rounded-xl text-xs font-semibold cursor-pointer"
                  >
                    {submitting ? (
                      <span className="inline-flex items-center gap-2">
                        <Loader2 className="h-4 w-4 animate-spin" /> Submitting…
                      </span>
                    ) : (
                      'Submit Request'
                    )}
                  </button>
                </div>
              </form>
            )}
          </>
        )}
      </div>
    </div>
  );
};
