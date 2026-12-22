import React from 'react';
import { AlertTriangle, CheckCircle2, Loader2 } from 'lucide-react';

/**
 * Honest server state banner for server-wired pages:
 * loading while fetching, the server's error message on failure (old values
 * stay on screen), and success only after a 2xx response.
 */
export const ServerStatusBanner: React.FC<{
  loading: boolean;
  saving: boolean;
  error: string | null;
  notice: string | null;
  sourceLabel: string;
}> = ({ loading, saving, error, notice, sourceLabel }) => {
  return (
    <div className="space-y-2">
      {(loading || saving) && (
        <div className="p-3 bg-cream-50/70 border border-[#ede8df] rounded-xl text-xs text-stone-600 flex items-center gap-2">
          <Loader2 className="w-4 h-4 animate-spin text-forest-700" />
          <span>{saving ? 'Saving to the server…' : `Loading ${sourceLabel} from the server…`}</span>
        </div>
      )}
      {error && (
        <div role="alert" className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
          <span>
            <strong>Server did not save this change:</strong> {error} The previous values are still shown.
          </span>
        </div>
      )}
      {notice && !error && (
        <div role="status" className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-800 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
          <span>{notice}</span>
        </div>
      )}
    </div>
  );
};

export default ServerStatusBanner;
