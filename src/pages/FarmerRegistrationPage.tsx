import React, { useEffect, useState } from 'react';
import { CheckCircle2, AlertCircle, Loader2, Milk, ArrowLeft } from 'lucide-react';

interface FarmerRegistrationPageProps {
  /** Return to the sign-in screen. */
  onBackToSignIn?: () => void;
}

interface ConsentDoc {
  version: string;
  text: string;
}

/**
 * Public farmer self-registration (no sign-in required).
 *
 * The consent text is fetched from GET /api/v1/farmer/register/consent —
 * the server is the single source of truth — and submitted back verbatim
 * with consent=true and the fetched version. The server refuses any
 * submission whose version/text differs, so what the farmer agreed to is
 * exactly what is stored. Nothing here creates a Farmer or a login: an
 * administrator reviews the request first (see docs/FARMER_REGISTRATION.md).
 */
export const FarmerRegistrationPage: React.FC<FarmerRegistrationPageProps> = ({ onBackToSignIn }) => {
  const [consentDoc, setConsentDoc] = useState<ConsentDoc | null>(null);
  const [consentLoading, setConsentLoading] = useState(true);
  const [consentError, setConsentError] = useState<string | null>(null);

  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [village, setVillage] = useState('');
  const [cattleCount, setCattleCount] = useState('0');
  const [consent, setConsent] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    let active = true;
    fetch('/api/v1/farmer/register/consent', { credentials: 'same-origin' })
      .then(async (res) => {
        if (!res.ok) throw new Error('Could not load the registration form.');
        const body = await res.json();
        if (!active) return;
        if (!body?.data?.version || !body?.data?.text) throw new Error('The registration form is incomplete.');
        setConsentDoc({ version: body.data.version, text: body.data.text });
      })
      .catch((err) => {
        if (active) setConsentError(err instanceof Error ? err.message : 'Could not load the registration form.');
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
      const res = await fetch('/api/v1/farmer/register', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          phone: phone.trim(),
          village: village.trim(),
          cattleCount: Number(cattleCount),
          consent,
          consentVersion: consentDoc.version,
          consentText: consentDoc.text,
        }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(body?.message || 'Registration could not be submitted. Please retry.');
      }
      setSubmitted(true);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Registration could not be submitted. Please retry.');
    } finally {
      setSubmitting(false);
    }
  };

  const registrationUrl = `${window.location.origin}/#/farmer-register`;

  return (
    <div className="min-h-screen bg-[#faf8f5] text-stone-900 flex items-center justify-center p-4">
      <div className="w-full max-w-xl bg-white border border-[#ede8df] rounded-3xl shadow-sm p-6 sm:p-8 space-y-5">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-2xl bg-forest-900 text-white flex items-center justify-center">
            <Milk className="w-5 h-5" />
          </div>
          <div>
            <h1 className="text-lg font-bold text-forest-950 font-sans">Register as a Milk Producer</h1>
            <p className="text-xs text-stone-500 font-sans">DairyOS · Farmer self-registration</p>
          </div>
        </div>

        {submitted ? (
          <div role="status" className="space-y-4 text-center py-4">
            <CheckCircle2 className="w-12 h-12 text-emerald-700 mx-auto" />
            <h2 className="text-base font-bold text-forest-950 font-sans">Registration received</h2>
            <p className="text-sm text-stone-600 font-sans leading-relaxed">
              Thank you, {name.trim()}. Your registration is pending review by an administrator.
              We will contact you on {phone.trim()} once it is reviewed. No login account has
              been created — the administrator will set up your portal access after approval.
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
              Fill in your details below. An administrator reviews every registration before
              enrolment — this form does not create a farmer record or a login by itself.
            </p>

            {consentLoading && (
              <div className="flex items-center gap-2 text-xs text-stone-500 font-sans">
                <Loader2 className="w-4 h-4 animate-spin" /> Loading the registration form…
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

                <div>
                  <label className="block text-xs font-semibold text-stone-700 mb-1.5">Full Name</label>
                  <input
                    type="text"
                    required
                    maxLength={100}
                    placeholder="e.g. Sanjaybhai Patel"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    className="w-full bg-[#faf8f5] border border-[#ede8df] rounded-xl px-3.5 py-2 text-xs text-stone-900 outline-none focus:border-forest-600 focus:bg-white"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-stone-700 mb-1.5">Mobile Number</label>
                    <input
                      type="tel"
                      required
                      inputMode="tel"
                      placeholder="10-digit mobile"
                      value={phone}
                      onChange={(e) => setPhone(e.target.value)}
                      className="w-full bg-[#faf8f5] border border-[#ede8df] rounded-xl px-3.5 py-2 text-xs text-stone-900 outline-none focus:border-forest-600 focus:bg-white"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-stone-700 mb-1.5">Cattle Count</label>
                    <input
                      type="number"
                      min="0"
                      max="500"
                      step="1"
                      required
                      value={cattleCount}
                      onChange={(e) => setCattleCount(e.target.value)}
                      className="w-full bg-[#faf8f5] border border-[#ede8df] rounded-xl px-3.5 py-2 text-xs text-stone-900 outline-none focus:border-forest-600 focus:bg-white"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-stone-700 mb-1.5">Village</label>
                  <input
                    type="text"
                    required
                    maxLength={100}
                    placeholder="Village or collection centre"
                    value={village}
                    onChange={(e) => setVillage(e.target.value)}
                    className="w-full bg-[#faf8f5] border border-[#ede8df] rounded-xl px-3.5 py-2 text-xs text-stone-900 outline-none focus:border-forest-600 focus:bg-white"
                  />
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
                    <span className="text-[11px] text-stone-400 font-mono break-all">{registrationUrl}</span>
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
                      'Submit Registration'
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
