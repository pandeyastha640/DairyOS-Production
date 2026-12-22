import React, { useEffect, useState } from 'react';
import { Farmer } from '../types/dairy';
import { useDairyERP } from '../context/DairyERPContext';
import { IS_STATIC_DEMO_MODE } from '../config/demo';
import { MetricCard } from '../components/common/MetricCard';
import { StatusBadge } from '../components/common/StatusBadge';
import { AreaTrendChart } from '../components/charts/Charts';
import { Modal } from '../components/common/Modal';
import {
  PageContainer,
  PageHeader,
  FilterBar,
  SearchInput,
} from '../components/common/DesignSystem';
import {
  Plus,
  CreditCard,
  Phone,
  Download,
  AlertCircle,
  Loader2,
  RefreshCw,
  Check,
  X,
} from 'lucide-react';
import { translate } from '../i18n';

/** One row from GET /api/v1/farmer/registrations. */
interface FarmerRegistrationRow {
  id: string;
  name: string;
  phone: string;
  village: string;
  cattleCount: number;
  consentVersion: string;
  consentedAt: string;
  status: 'Pending' | 'Approved' | 'Rejected';
  reviewedBy?: string | null;
  reviewedAt?: string | null;
  rejectionReason?: string | null;
  farmerCode?: string | null;
  createdAt: string;
}

/** One row from GET /api/v1/farmer/portal-access-requests (D6). */
interface PortalAccessRequestRow {
  id: string;
  farmerCode: string;
  farmerName: string;
  phone: string;
  email: string;
  consentVersion: string;
  consentedAt: string;
  status: 'Pending' | 'Approved' | 'Rejected';
  reviewedBy?: string | null;
  reviewedAt?: string | null;
  rejectionReason?: string | null;
  linkedUserId?: string | null;
  createdAt: string;
}

/** One row from GET /api/v1/farmers/:farmerCode/bank-accounts. The account
 *  number arrives masked only (****1234) — the full number never leaves
 *  the server. */
interface BankAccountRow {
  id: string;
  farmerId: string;
  accountHolderName: string;
  accountNumberMasked: string;
  ifscCode: string;
  verificationStatus: 'Unverified' | 'Verified' | 'Rejected';
  isActive: boolean;
  verifiedBy?: string | null;
  verifiedAt?: string | null;
  rejectionReason?: string | null;
  createdAt: string;
}

interface FarmerManagementPageProps {
  farmers: Farmer[];
  onAddFarmer: (farmer: Omit<Farmer, 'id'>) => Promise<Farmer>;
  selectedFarmerId?: string;
}

export const FarmerManagementPage: React.FC<FarmerManagementPageProps> = ({
  farmers,
  onAddFarmer,
  selectedFarmerId,
}) => {
  const { settings, collectionsList, language, currentRole } = useDairyERP();
  const [search, setSearch] = useState('');
  const [villageFilter, setVillageFilter] = useState('All');
  const [statusFilter, setStatusFilter] = useState<'All' | 'Active' | 'Under Review' | 'Inactive'>('All');
  const [activeProfile, setActiveProfile] = useState<Farmer | null>(() => {
    if (selectedFarmerId) {
      return farmers.find((f) => f.id === selectedFarmerId) || null;
    }
    return null;
  });
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [isSavingFarmer, setIsSavingFarmer] = useState(false);
  const [farmerError, setFarmerError] = useState<string | null>(null);

  // New Farmer Form
  const [newName, setNewName] = useState('');
  const [newVillage, setNewVillage] = useState('Anand Rural');
  const [newPhone, setNewPhone] = useState('');
  const [newCattle, setNewCattle] = useState('0');
  const [newBank, setNewBank] = useState('');

  // ---- Self-registration review queue (server mode only) ----
  // Approval creates the Farmer and optionally links an existing portal
  // user; no login credentials are created here. See
  // docs/FARMER_REGISTRATION.md.
  const [registrations, setRegistrations] = useState<FarmerRegistrationRow[]>([]);
  const [registrationsLoading, setRegistrationsLoading] = useState(false);
  const [registrationsError, setRegistrationsError] = useState<string | null>(null);
  const [registrationStatusFilter, setRegistrationStatusFilter] = useState<'Pending' | 'Approved' | 'Rejected'>('Pending');
  const [reviewing, setReviewing] = useState<FarmerRegistrationRow | null>(null);
  const [reviewAction, setReviewAction] = useState<'approve' | 'reject' | null>(null);
  const [linkUserEmail, setLinkUserEmail] = useState('');
  const [rejectReason, setRejectReason] = useState('');
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewNotice, setReviewNotice] = useState<string | null>(null);

  // ---- Portal-access review queue (D6, server mode only) ----
  // Approval creates (or links) a Farmer-role portal User for the
  // existing farmer; no password is set — the farmer sets it via the
  // password-reset link. See docs/PORTAL_ACCESS.md.
  const [portalRequests, setPortalRequests] = useState<PortalAccessRequestRow[]>([]);
  const [portalRequestsLoading, setPortalRequestsLoading] = useState(false);
  const [portalRequestsError, setPortalRequestsError] = useState<string | null>(null);
  const [portalStatusFilter, setPortalStatusFilter] = useState<'Pending' | 'Approved' | 'Rejected'>('Pending');
  const [portalReviewing, setPortalReviewing] = useState<PortalAccessRequestRow | null>(null);
  const [portalReviewAction, setPortalReviewAction] = useState<'approve' | 'reject' | null>(null);
  const [portalRejectReason, setPortalRejectReason] = useState('');
  const [portalReviewBusy, setPortalReviewBusy] = useState(false);
  const [portalNotice, setPortalNotice] = useState<string | null>(null);

  // ---- Bank-account (beneficiary) registry (server mode only) ----
  // One verified active account per farmer is the payout beneficiary.
  // Numbers are shown masked only; verify/deactivate are finance actions.
  // See docs/PAYMENTS.md §5.
  const canManageBankAccounts = currentRole === 'Finance Manager' || currentRole === 'CEO';
  const [bankAccounts, setBankAccounts] = useState<BankAccountRow[]>([]);
  const [bankAccountsLoading, setBankAccountsLoading] = useState(false);
  const [bankAccountsError, setBankAccountsError] = useState<string | null>(null);
  const [bankNotice, setBankNotice] = useState<string | null>(null);
  const [bankBusy, setBankBusy] = useState(false);
  const [newHolderName, setNewHolderName] = useState('');
  const [newAccountNumber, setNewAccountNumber] = useState('');
  const [newIfsc, setNewIfsc] = useState('');

  const loadBankAccounts = async (farmerCode: string) => {
    if (IS_STATIC_DEMO_MODE) return;
    setBankAccountsLoading(true);
    setBankAccountsError(null);
    try {
      const res = await fetch(`/api/v1/farmers/${encodeURIComponent(farmerCode)}/bank-accounts`, { credentials: 'same-origin' });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(body?.message || 'Could not load bank accounts.');
      setBankAccounts(Array.isArray(body?.data) ? body.data : []);
    } catch (err) {
      setBankAccountsError(err instanceof Error ? err.message : 'Could not load bank accounts.');
    } finally {
      setBankAccountsLoading(false);
    }
  };

  useEffect(() => {
    if (!activeProfile || IS_STATIC_DEMO_MODE) {
      setBankAccounts([]);
      return;
    }
    setBankNotice(null);
    setNewHolderName('');
    setNewAccountNumber('');
    setNewIfsc('');
    void loadBankAccounts(activeProfile.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeProfile?.id]);

  const handleAddBankAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeProfile) return;
    setBankBusy(true);
    setBankNotice(null);
    setBankAccountsError(null);
    try {
      const res = await fetch(`/api/v1/farmers/${encodeURIComponent(activeProfile.id)}/bank-accounts`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountHolderName: newHolderName.trim(),
          accountNumber: newAccountNumber.trim(),
          ifscCode: newIfsc.trim(),
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.message || 'Could not add the bank account.');
      setBankNotice('Bank account added as Unverified. Verify it before it can receive payouts.');
      setNewHolderName('');
      setNewAccountNumber('');
      setNewIfsc('');
      await loadBankAccounts(activeProfile.id);
    } catch (err) {
      setBankAccountsError(err instanceof Error ? err.message : 'Could not add the bank account.');
    } finally {
      setBankBusy(false);
    }
  };

  const handleBankAccountAction = async (accountId: string, action: 'verify' | 'deactivate') => {
    if (!activeProfile) return;
    setBankBusy(true);
    setBankNotice(null);
    setBankAccountsError(null);
    try {
      const res = await fetch(`/api/v1/farmers/${encodeURIComponent(activeProfile.id)}/bank-accounts/${accountId}/${action}`, {
        method: 'POST',
        credentials: 'same-origin',
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.message || `Could not ${action} the bank account.`);
      setBankNotice(action === 'verify'
        ? 'Bank account verified. Any other active account for this farmer was deactivated.'
        : 'Bank account deactivated. The record is kept for audit.');
      await loadBankAccounts(activeProfile.id);
    } catch (err) {
      setBankAccountsError(err instanceof Error ? err.message : `Could not ${action} the bank account.`);
    } finally {
      setBankBusy(false);
    }
  };

  const registrationLink = `${window.location.origin}/#/farmer-register`;

  const loadRegistrations = async (status: 'Pending' | 'Approved' | 'Rejected' = registrationStatusFilter) => {
    if (IS_STATIC_DEMO_MODE) return;
    setRegistrationsLoading(true);
    setRegistrationsError(null);
    try {
      const res = await fetch(`/api/v1/farmer/registrations?status=${status}`, { credentials: 'same-origin' });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(body?.message || 'Could not load registration requests.');
      setRegistrations(Array.isArray(body?.data) ? body.data : []);
    } catch (err) {
      setRegistrationsError(err instanceof Error ? err.message : 'Could not load registration requests.');
    } finally {
      setRegistrationsLoading(false);
    }
  };

  useEffect(() => {
    void loadRegistrations('Pending');
    void loadPortalAccessRequests('Pending');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const portalAccessLink = `${window.location.origin}/#/farmer-portal-access`;

  const loadPortalAccessRequests = async (status: 'Pending' | 'Approved' | 'Rejected' = portalStatusFilter) => {
    if (IS_STATIC_DEMO_MODE) return;
    setPortalRequestsLoading(true);
    setPortalRequestsError(null);
    try {
      const res = await fetch(`/api/v1/farmer/portal-access-requests?status=${status}`, { credentials: 'same-origin' });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(body?.message || 'Could not load portal-access requests.');
      setPortalRequests(Array.isArray(body?.data) ? body.data : []);
    } catch (err) {
      setPortalRequestsError(err instanceof Error ? err.message : 'Could not load portal-access requests.');
    } finally {
      setPortalRequestsLoading(false);
    }
  };

  const handlePortalReview = async () => {
    if (!portalReviewing || !portalReviewAction) return;
    setPortalReviewBusy(true);
    setPortalNotice(null);
    try {
      const endpoint = `/api/v1/farmer/portal-access-requests/${portalReviewing.id}/${portalReviewAction === 'approve' ? 'approve' : 'reject'}`;
      const body = portalReviewAction === 'approve'
        ? {}
        : { reason: portalRejectReason.trim() };
      const res = await fetch(endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.message || `Could not ${portalReviewAction} the portal-access request.`);
      if (portalReviewAction === 'approve') {
        const email = data?.data?.linkedUser?.email;
        setPortalNotice(email
          ? `Approved — portal login created for ${email} (${portalReviewing.farmerCode}). No password was set; the farmer sets it via the password-reset link.`
          : 'Approved.');
      } else {
        setPortalNotice('Portal-access request rejected.');
      }
      setPortalReviewing(null);
      setPortalReviewAction(null);
      setPortalRejectReason('');
      await loadPortalAccessRequests();
    } catch (err) {
      setPortalNotice(err instanceof Error ? err.message : 'Review failed. Please retry.');
    } finally {
      setPortalReviewBusy(false);
    }
  };

  const handleReview = async () => {
    if (!reviewing || !reviewAction) return;
    setReviewBusy(true);
    setReviewNotice(null);
    try {
      const endpoint = `/api/v1/farmer/registrations/${reviewing.id}/${reviewAction === 'approve' ? 'approve' : 'reject'}`;
      const body = reviewAction === 'approve'
        ? { userEmail: linkUserEmail.trim() || undefined }
        : { reason: rejectReason.trim() };
      const res = await fetch(endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.message || `Could not ${reviewAction} the registration.`);
      if (reviewAction === 'approve') {
        const farmerCode = data?.data?.farmer?.farmerCode;
        setReviewNotice(farmerCode
          ? `Approved — farmer ${farmerCode} created${data?.data?.linkedUser ? ` and linked to ${data.data.linkedUser.email}` : '. No login was created; provision the portal user separately'}.`
          : 'Approved.');
        // The new farmer lives on the server now; tell the rest of the app
        // to refetch its lists (DairyERPContext listens for this event).
        window.dispatchEvent(new CustomEvent('dairyos:data-changed', {
          detail: { modules: ['farmers'], source: 'farmer-management' },
        }));
      } else {
        setReviewNotice('Registration rejected.');
      }
      setReviewing(null);
      setReviewAction(null);
      setLinkUserEmail('');
      setRejectReason('');
      await loadRegistrations();
    } catch (err) {
      setReviewNotice(err instanceof Error ? err.message : 'Review failed. Please retry.');
    } finally {
      setReviewBusy(false);
    }
  };

  const totalFarmers = farmers.length;
  const activeCount = farmers.filter((f) => f.status === 'Active').length;
  const underReviewCount = farmers.filter((f) => f.status === 'Under Review').length;
  const inactiveCount = farmers.filter((f) => f.status === 'Inactive').length;
  const totalLitres = farmers.reduce((acc, f) => acc + f.todayMilkL, 0);
  const avgLitres = totalFarmers > 0 ? (totalLitres / totalFarmers).toFixed(1) : '0';
  const totalPayable = farmers.reduce((acc, f) => acc + f.todayPayable, 0);
  const avgFat = (farmers.reduce((acc, f) => acc + f.avgFat, 0) / Math.max(1, totalFarmers)).toFixed(
    2
  );
  const avgSNF = (farmers.reduce((acc, f) => acc + f.avgSNF, 0) / Math.max(1, totalFarmers)).toFixed(
    2
  );

  const villages = Array.from(new Set(farmers.map((f) => f.village)));

  const filteredFarmers = farmers.filter((f) => {
    const matchesSearch =
      f.id.toLowerCase().includes(search.toLowerCase()) ||
      f.name.toLowerCase().includes(search.toLowerCase()) ||
      f.contactNumber.toLowerCase().includes(search.toLowerCase()) ||
      f.village.toLowerCase().includes(search.toLowerCase());
    const matchesVillage = villageFilter === 'All' || f.village === villageFilter;
    const matchesStatus = statusFilter === 'All' || f.status === statusFilter;
    return matchesSearch && matchesVillage && matchesStatus;
  });

  const handleCreateFarmer = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSavingFarmer(true);
    setFarmerError(null);
    const newFarmer: Omit<Farmer, 'id'> = {
      name: newName.trim(),
      village: newVillage,
      contactNumber: newPhone.trim(),
      cattleCount: Number(newCattle),
      todayMilkL: 0,
      morningMilkL: 0,
      eveningMilkL: 0,
      avgFat: 0,
      avgSNF: 0,
      ratePerL: 0,
      todayPayable: 0,
      status: 'Active',
      bankAccount: newBank,
      joinedDate: new Date().toISOString().split('T')[0],
      demoPerformanceScore: 0,
      supplyHistory: [],
      paymentHistory: [],
    };

    try {
      const savedFarmer = await onAddFarmer(newFarmer);
      setActiveProfile(savedFarmer);
      setIsAddModalOpen(false);
      setNewName('');
      setNewPhone('');
      setNewCattle('0');
      setNewBank('');
    } catch (error) {
      setFarmerError(error instanceof Error ? error.message : 'Farmer registration failed. Please try again.');
    } finally {
      setIsSavingFarmer(false);
    }
  };

  return (
    <PageContainer>
      {/* 1. Header */}
      <PageHeader
        title={translate(language, 'Farmer Directory')}
        subtitle={IS_STATIC_DEMO_MODE ? 'Browse synthetic farmer records and add a sample profile saved in this browser.' : 'Producer registry, village milk pourer logs, automated fat/SNF pricing rates, and payment records.'}
        statusBadge={IS_STATIC_DEMO_MODE ? 'Sample data · browser only' : 'Farmer records saved to server'}
        actions={
          <button
            onClick={() => setIsAddModalOpen(true)}
            className="px-4 py-2 bg-forest-800 hover:bg-forest-900 text-white rounded-xl text-xs font-semibold shadow-xs transition-all duration-150 flex items-center gap-2 cursor-pointer shadow-forest-950/20 active:scale-98"
          >
            <Plus className="w-4 h-4" />
            <span>{translate(language, 'Add Farmer')}</span>
          </button>
        }
      />

      {/* 2. KPI Dashboard */}
      <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-4 gap-3">
        <MetricCard
          label="Total Farmers"
          value={totalFarmers}
          unit="Producers"
          trend="up"
          changeText="Enrolled"
        />
        <MetricCard
          label="Active Pourers"
          value={activeCount}
          unit="Farmers"
          trend="neutral"
          changeText="Pouring today"
        />
        <MetricCard
          label="Avg Supply"
          value={avgLitres}
          unit="L/farmer"
          trend="down"
          changePct={-4.2}
          changeText="Daily avg"
        />
        <MetricCard
          label="Avg Fat %"
          value={avgFat}
          unit="%"
          trend="up"
          changeText="Quality benchmark"
        />
        <MetricCard
          label="Avg SNF %"
          value={avgSNF}
          unit="%"
          trend="neutral"
          changeText="Solid-not-fat"
        />
        <MetricCard
          label="Today's Payable"
          value={`₹${(totalPayable / 1000).toFixed(1)}k`}
          unit=""
          trend="down"
          changeText="Procurement cost"
        />
        <MetricCard
          label="Avg Rate"
          value="Illustrative"
          unit="/Litre"
          trend="neutral"
          changeText="Two-axis pricing"
        />
      </div>

      {/* 3. Filter and Search Bar */}
      <FilterBar onReset={() => { setSearch(''); setVillageFilter('All'); setStatusFilter('All'); }}>
        <SearchInput
          value={search}
          onChange={setSearch}
          placeholder="Search Farmer ID, Name or Village..."
        />

        <div className="flex bg-[#f5f2eb] border border-[#ede8df] rounded-xl p-0.5 text-xs">
          <button
            onClick={() => setStatusFilter('All')}
            className={`px-3 py-1 rounded-lg transition-all duration-150 cursor-pointer ${
              statusFilter === 'All'
                ? 'bg-white text-forest-950 font-bold shadow-xs'
                : 'text-stone-600 hover:text-stone-900'
            }`}
          >
            All ({totalFarmers})
          </button>
          <button
            onClick={() => setStatusFilter('Active')}
            className={`px-3 py-1 rounded-lg transition-all duration-150 cursor-pointer ${
              statusFilter === 'Active'
                ? 'bg-white text-forest-900 font-bold shadow-xs'
                : 'text-stone-600 hover:text-stone-900'
            }`}
          >
            Active ({activeCount})
          </button>
          <button
            onClick={() => setStatusFilter('Under Review')}
            className={`px-3 py-1 rounded-lg transition-all duration-150 cursor-pointer ${
              statusFilter === 'Under Review'
                ? 'bg-white text-amber-900 font-bold shadow-xs'
                : 'text-stone-600 hover:text-stone-900'
            }`}
          >
            Under Review ({underReviewCount})
          </button>
          <button
            onClick={() => setStatusFilter('Inactive')}
            className={`px-3 py-1 rounded-lg transition-all duration-150 cursor-pointer ${
              statusFilter === 'Inactive'
                ? 'bg-white text-rose-900 font-bold shadow-xs'
                : 'text-stone-600 hover:text-stone-900'
            }`}
          >
            Inactive ({inactiveCount})
          </button>
        </div>

        <div className="flex items-center gap-2">
          <span className="text-xs text-stone-500 font-medium">Village:</span>
          <select
            value={villageFilter}
            onChange={(e) => setVillageFilter(e.target.value)}
            className="bg-[#faf8f5] border border-[#ede8df] rounded-xl px-3 py-1.5 text-xs text-stone-800 outline-none shadow-2xs cursor-pointer focus:border-forest-600"
          >
            <option value="All">All Villages ({totalFarmers})</option>
            {villages.map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </select>
        </div>

        <span className="text-xs text-stone-500 font-mono">
          Showing <strong className="text-forest-900 font-bold">{filteredFarmers.length}</strong> of {totalFarmers}
        </span>
      </FilterBar>

      {/* 3b. SELF-REGISTRATION REVIEW QUEUE (server mode only) */}
      {!IS_STATIC_DEMO_MODE && (
        <section className="bg-[#fdfcfb] border border-[#ede8df] rounded-2xl shadow-xs p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-forest-950 font-sans">Self-Registration Requests</h2>
              <p className="text-[11px] text-stone-500 font-sans">
                Farmers register themselves from the public form; approval creates the farmer record.
                No login is created automatically — provision portal access separately after approval.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[11px] text-stone-500 font-mono break-all max-w-56 truncate" title={registrationLink}>
                {registrationLink}
              </span>
              <button
                type="button"
                onClick={() => { void navigator.clipboard?.writeText(registrationLink).catch(() => undefined); setReviewNotice('Registration link copied.'); }}
                className="px-2.5 py-1.5 bg-cream-100 hover:bg-cream-200 text-stone-800 border border-[#ede8df] rounded-lg text-[11px] font-sans font-semibold cursor-pointer"
              >
                Copy Link
              </button>
              <button
                type="button"
                onClick={() => void loadRegistrations()}
                disabled={registrationsLoading}
                className="px-2.5 py-1.5 bg-[#fdfcfb] hover:bg-cream-100 text-forest-900 border border-[#ede8df] rounded-lg text-[11px] font-sans font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-60"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${registrationsLoading ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            </div>
          </div>

          <div className="flex bg-[#f5f2eb] border border-[#ede8df] rounded-xl p-0.5 text-xs w-fit">
            {(['Pending', 'Approved', 'Rejected'] as const).map((status) => (
              <button
                key={status}
                onClick={() => { setRegistrationStatusFilter(status); void loadRegistrations(status); }}
                className={`px-3 py-1 rounded-lg transition-all duration-150 cursor-pointer ${
                  registrationStatusFilter === status
                    ? 'bg-white text-forest-950 font-bold shadow-xs'
                    : 'text-stone-600 hover:text-stone-900'
                }`}
              >
                {status} ({status === registrationStatusFilter ? registrations.length : '…'})
              </button>
            ))}
          </div>

          {reviewNotice && (
            <div role="status" className="rounded-xl border border-sage-200 bg-sage-50 p-3 text-xs text-forest-900 font-sans">
              {reviewNotice}
            </div>
          )}
          {registrationsError && (
            <div role="alert" className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{registrationsError}</span>
            </div>
          )}

          {registrationsLoading ? (
            <div className="flex items-center gap-2 text-xs text-stone-500 font-sans py-2">
              <Loader2 className="w-4 h-4 animate-spin" /> Loading requests…
            </div>
          ) : registrations.length === 0 ? (
            <p className="text-xs text-stone-400 font-sans py-2">No {registrationStatusFilter.toLowerCase()} registration requests.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-[#faf8f5] border-b border-[#ede8df] text-stone-600 font-semibold uppercase tracking-wider text-[11px]">
                  <tr>
                    <th className="px-3 py-2">Name</th>
                    <th className="px-3 py-2">Phone</th>
                    <th className="px-3 py-2">Village</th>
                    <th className="px-3 py-2">Cattle</th>
                    <th className="px-3 py-2">Consent</th>
                    <th className="px-3 py-2">Submitted</th>
                    <th className="px-3 py-2">Status</th>
                    <th className="px-3 py-2 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#ede8df] text-stone-700 font-mono tabular-nums">
                  {registrations.map((r) => (
                    <tr key={r.id} className="hover:bg-cream-50/70">
                      <td className="px-3 py-2 font-sans font-bold text-forest-950">{r.name}</td>
                      <td className="px-3 py-2">{r.phone}</td>
                      <td className="px-3 py-2 font-sans text-stone-600">{r.village}</td>
                      <td className="px-3 py-2">{r.cattleCount}</td>
                      <td className="px-3 py-2 font-sans text-stone-600">{r.consentVersion} · {String(r.consentedAt).slice(0, 10)}</td>
                      <td className="px-3 py-2">{String(r.createdAt).slice(0, 10)}</td>
                      <td className="px-3 py-2 font-sans">
                        <StatusBadge status={r.status === 'Pending' ? 'Under Review' : r.status === 'Approved' ? 'Active' : 'Inactive'} size="sm" />
                      </td>
                      <td className="px-3 py-2 text-right">
                        {r.status === 'Pending' ? (
                          <div className="flex justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => { setReviewing(r); setReviewAction('approve'); setLinkUserEmail(''); setRejectReason(''); }}
                              className="px-2.5 py-1 bg-emerald-700 hover:bg-emerald-800 text-white rounded-lg text-[11px] font-sans font-semibold flex items-center gap-1 cursor-pointer"
                            >
                              <Check className="w-3 h-3" /> Approve
                            </button>
                            <button
                              type="button"
                              onClick={() => { setReviewing(r); setReviewAction('reject'); setLinkUserEmail(''); setRejectReason(''); }}
                              className="px-2.5 py-1 bg-white hover:bg-rose-50 text-rose-700 border border-rose-200 rounded-lg text-[11px] font-sans font-semibold flex items-center gap-1 cursor-pointer"
                            >
                              <X className="w-3 h-3" /> Reject
                            </button>
                          </div>
                        ) : (
                          <span className="text-[11px] text-stone-500 font-sans">
                            {r.farmerCode ? `${r.farmerCode} · ` : ''}{r.reviewedBy || ''}{r.rejectionReason ? ` — ${r.rejectionReason}` : ''}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {reviewing && reviewAction && (
            <div className="rounded-2xl border border-[#ede8df] bg-cream-50/70 p-4 space-y-3">
              <div className="text-xs font-bold text-forest-950 font-sans">
                {reviewAction === 'approve' ? 'Approve' : 'Reject'} registration — {reviewing.name} ({reviewing.phone}, {reviewing.village})
              </div>
              {reviewAction === 'approve' ? (
                <div>
                  <label className="block text-xs font-semibold text-stone-700 mb-1.5">
                    Link an existing portal user (optional)
                  </label>
                  <input
                    type="email"
                    placeholder="user@example.com — leave blank to approve without a login"
                    value={linkUserEmail}
                    onChange={(e) => setLinkUserEmail(e.target.value)}
                    className="w-full bg-white border border-[#ede8df] rounded-xl px-3.5 py-2 text-xs text-stone-900 outline-none focus:border-forest-600"
                  />
                  <p className="text-[11px] text-stone-500 font-sans mt-1.5 leading-relaxed">
                    The user must already exist. No password is set here — provision the initial
                    password through the existing user-provisioning flow. If left blank, only the
                    farmer record is created.
                  </p>
                </div>
              ) : (
                <div>
                  <label className="block text-xs font-semibold text-stone-700 mb-1.5">Rejection reason (required)</label>
                  <input
                    type="text"
                    required
                    maxLength={500}
                    placeholder="e.g. Phone number could not be verified"
                    value={rejectReason}
                    onChange={(e) => setRejectReason(e.target.value)}
                    className="w-full bg-white border border-[#ede8df] rounded-xl px-3.5 py-2 text-xs text-stone-900 outline-none focus:border-forest-600"
                  />
                </div>
              )}
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => { setReviewing(null); setReviewAction(null); }}
                  className="px-3 py-2 text-xs text-stone-600 hover:text-stone-900 font-medium cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => void handleReview()}
                  disabled={reviewBusy || (reviewAction === 'reject' && !rejectReason.trim())}
                  className={`px-4 py-2 rounded-xl text-xs font-semibold text-white cursor-pointer disabled:opacity-60 ${reviewAction === 'approve' ? 'bg-emerald-700 hover:bg-emerald-800' : 'bg-rose-700 hover:bg-rose-800'}`}
                >
                  {reviewBusy ? <span className="inline-flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Working…</span> : reviewAction === 'approve' ? 'Confirm Approval' : 'Confirm Rejection'}
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      {/* 3c. PORTAL-ACCESS REVIEW QUEUE (D6, server mode only) */}
      {!IS_STATIC_DEMO_MODE && (
        <section className="bg-[#fdfcfb] border border-[#ede8df] rounded-2xl shadow-xs p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-forest-950 font-sans">Portal Access Requests</h2>
              <p className="text-[11px] text-stone-500 font-sans">
                Existing farmers request a portal login from the public form; approval creates (or
                links) a Farmer-role portal user. No password is set — the farmer sets it via the
                password-reset link.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[11px] text-stone-500 font-mono break-all max-w-56 truncate" title={portalAccessLink}>
                {portalAccessLink}
              </span>
              <button
                type="button"
                onClick={() => { void navigator.clipboard?.writeText(portalAccessLink).catch(() => undefined); setPortalNotice('Portal-access link copied.'); }}
                className="px-2.5 py-1.5 bg-cream-100 hover:bg-cream-200 text-stone-800 border border-[#ede8df] rounded-lg text-[11px] font-sans font-semibold cursor-pointer"
              >
                Copy Link
              </button>
              <button
                type="button"
                onClick={() => void loadPortalAccessRequests()}
                disabled={portalRequestsLoading}
                className="px-2.5 py-1.5 bg-[#fdfcfb] hover:bg-cream-100 text-forest-900 border border-[#ede8df] rounded-lg text-[11px] font-sans font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-60"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${portalRequestsLoading ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            </div>
          </div>

          <div className="flex bg-[#f5f2eb] border border-[#ede8df] rounded-xl p-0.5 text-xs w-fit">
            {(['Pending', 'Approved', 'Rejected'] as const).map((status) => (
              <button
                key={status}
                onClick={() => { setPortalStatusFilter(status); void loadPortalAccessRequests(status); }}
                className={`px-3 py-1 rounded-lg transition-all duration-150 cursor-pointer ${
                  portalStatusFilter === status
                    ? 'bg-white text-forest-950 font-bold shadow-xs'
                    : 'text-stone-600 hover:text-stone-900'
                }`}
              >
                {status} ({status === portalStatusFilter ? portalRequests.length : '…'})
              </button>
            ))}
          </div>

          {portalNotice && (
            <div role="status" className="rounded-xl border border-sage-200 bg-sage-50 p-3 text-xs text-forest-900 font-sans">
              {portalNotice}
            </div>
          )}
          {portalRequestsError && (
            <div role="alert" className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{portalRequestsError}</span>
            </div>
          )}

          {portalRequestsLoading ? (
            <div className="flex items-center gap-2 text-xs text-stone-500 font-sans py-2">
              <Loader2 className="w-4 h-4 animate-spin" /> Loading requests…
            </div>
          ) : portalRequests.length === 0 ? (
            <p className="text-xs text-stone-400 font-sans py-2">No {portalStatusFilter.toLowerCase()} portal-access requests.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-[#faf8f5] border-b border-[#ede8df] text-stone-600 font-semibold uppercase tracking-wider text-[11px]">
                  <tr>
                    <th className="px-3 py-2">Farmer</th>
                    <th className="px-3 py-2">Farmer Code</th>
                    <th className="px-3 py-2">Phone</th>
                    <th className="px-3 py-2">Portal Email</th>
                    <th className="px-3 py-2">Consent</th>
                    <th className="px-3 py-2">Submitted</th>
                    <th className="px-3 py-2">Status</th>
                    <th className="px-3 py-2 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#ede8df] text-stone-700 font-mono tabular-nums">
                  {portalRequests.map((r) => (
                    <tr key={r.id} className="hover:bg-cream-50/70">
                      <td className="px-3 py-2 font-sans font-bold text-forest-950">{r.farmerName}</td>
                      <td className="px-3 py-2">{r.farmerCode}</td>
                      <td className="px-3 py-2">{r.phone}</td>
                      <td className="px-3 py-2 font-sans text-stone-600">{r.email}</td>
                      <td className="px-3 py-2 font-sans text-stone-600">{r.consentVersion} · {String(r.consentedAt).slice(0, 10)}</td>
                      <td className="px-3 py-2">{String(r.createdAt).slice(0, 10)}</td>
                      <td className="px-3 py-2 font-sans">
                        <StatusBadge status={r.status === 'Pending' ? 'Under Review' : r.status === 'Approved' ? 'Active' : 'Inactive'} size="sm" />
                      </td>
                      <td className="px-3 py-2 text-right">
                        {r.status === 'Pending' ? (
                          <div className="flex justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => { setPortalReviewing(r); setPortalReviewAction('approve'); setPortalRejectReason(''); }}
                              className="px-2.5 py-1 bg-emerald-700 hover:bg-emerald-800 text-white rounded-lg text-[11px] font-sans font-semibold flex items-center gap-1 cursor-pointer"
                            >
                              <Check className="w-3 h-3" /> Approve
                            </button>
                            <button
                              type="button"
                              onClick={() => { setPortalReviewing(r); setPortalReviewAction('reject'); setPortalRejectReason(''); }}
                              className="px-2.5 py-1 bg-white hover:bg-rose-50 text-rose-700 border border-rose-200 rounded-lg text-[11px] font-sans font-semibold flex items-center gap-1 cursor-pointer"
                            >
                              <X className="w-3 h-3" /> Reject
                            </button>
                          </div>
                        ) : (
                          <span className="text-[11px] text-stone-500 font-sans">
                            {r.reviewedBy || ''}{r.rejectionReason ? ` — ${r.rejectionReason}` : ''}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {portalReviewing && portalReviewAction && (
            <div className="rounded-2xl border border-[#ede8df] bg-cream-50/70 p-4 space-y-3">
              <div className="text-xs font-bold text-forest-950 font-sans">
                {portalReviewAction === 'approve' ? 'Approve' : 'Reject'} portal access — {portalReviewing.farmerName} ({portalReviewing.farmerCode}, {portalReviewing.phone})
              </div>
              {portalReviewAction === 'approve' ? (
                <p className="text-[11px] text-stone-500 font-sans leading-relaxed">
                  Approval creates a Farmer-role portal login for {portalReviewing.email} linked to{' '}
                  {portalReviewing.farmerCode}. No password is set — the farmer sets their own password
                  through the password-reset link sent to that email address.
                </p>
              ) : (
                <div>
                  <label className="block text-xs font-semibold text-stone-700 mb-1.5">Rejection reason (required)</label>
                  <input
                    type="text"
                    required
                    maxLength={500}
                    placeholder="e.g. Phone number could not be verified"
                    value={portalRejectReason}
                    onChange={(e) => setPortalRejectReason(e.target.value)}
                    className="w-full bg-white border border-[#ede8df] rounded-xl px-3.5 py-2 text-xs text-stone-900 outline-none focus:border-forest-600"
                  />
                </div>
              )}
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => { setPortalReviewing(null); setPortalReviewAction(null); }}
                  className="px-3 py-2 text-xs text-stone-600 hover:text-stone-900 font-medium cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => void handlePortalReview()}
                  disabled={portalReviewBusy || (portalReviewAction === 'reject' && !portalRejectReason.trim())}
                  className={`px-4 py-2 rounded-xl text-xs font-semibold text-white cursor-pointer disabled:opacity-60 ${portalReviewAction === 'approve' ? 'bg-emerald-700 hover:bg-emerald-800' : 'bg-rose-700 hover:bg-rose-800'}`}
                >
                  {portalReviewBusy ? <span className="inline-flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Working…</span> : portalReviewAction === 'approve' ? 'Confirm Approval' : 'Confirm Rejection'}
                </button>
              </div>
            </div>
          )}
        </section>
      )}

      {/* 4. Farmers Table */}
      <div className="bg-[#fdfcfb] border border-[#ede8df] rounded-2xl overflow-hidden shadow-xs">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-[#faf8f5] border-b border-[#ede8df] text-stone-600 font-semibold uppercase tracking-wider text-[11px]">
              <tr>
                <th className="px-4 py-3">Farmer ID</th>
                <th className="px-4 py-3">Farmer Name</th>
                <th className="px-4 py-3">Village</th>
                <th className="px-4 py-3">Cattle Count</th>
                <th className="px-4 py-3">Today's Milk</th>
                <th className="px-4 py-3">Fat %</th>
                <th className="px-4 py-3">SNF %</th>
                <th className="px-4 py-3">Rate / L</th>
                <th className="px-4 py-3">Today's Payable</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#ede8df] text-stone-700 font-mono tabular-nums">
              {filteredFarmers.length === 0 ? (
                <tr>
                  <td colSpan={11} className="px-4 py-8 text-center text-xs text-stone-400 font-sans">
                    No farmers found matching query.
                  </td>
                </tr>
              ) : (
                filteredFarmers.map((farmer) => (
                  <tr
                    key={farmer.id}
                    onClick={() => setActiveProfile(farmer)}
                    className="hover:bg-cream-50/70 cursor-pointer transition-colors"
                  >
                    <td className="px-4 py-3 font-bold text-forest-900">{farmer.id}</td>
                    <td className="px-4 py-3 font-sans font-bold text-forest-950">
                      {farmer.name}
                    </td>
                    <td className="px-4 py-3 font-sans text-stone-600">{farmer.village}</td>
                    <td className="px-4 py-3">{farmer.cattleCount} animals</td>
                    <td className="px-4 py-3 font-bold text-stone-900">{farmer.todayMilkL} L</td>
                    <td className="px-4 py-3 text-forest-800 font-semibold">{farmer.avgFat}%</td>
                    <td className="px-4 py-3">{farmer.avgSNF}%</td>
                    <td className="px-4 py-3">₹{farmer.ratePerL.toFixed(2)}</td>
                    <td className="px-4 py-3 font-bold text-forest-900">
                      ₹{farmer.todayPayable.toLocaleString()}
                    </td>
                    <td className="px-4 py-3 font-sans">
                      <StatusBadge status={farmer.status} size="sm" />
                    </td>
                    <td className="px-4 py-3 text-right">
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setActiveProfile(farmer);
                        }}
                        className="px-2.5 py-1 bg-[#fdfcfb] hover:bg-cream-100 text-forest-900 border border-[#ede8df] rounded-lg text-[11px] font-sans font-semibold transition-colors cursor-pointer shadow-2xs"
                      >
                        Ledger
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 5. FARMER PROFILE MODAL */}
      {activeProfile && (
        <Modal
          isOpen={!!activeProfile}
          onClose={() => setActiveProfile(null)}
          title={`Farmer Profile: ${activeProfile.name} (${activeProfile.id})`}
          subtitle={`Village: ${activeProfile.village} · Contact: ${activeProfile.contactNumber}`}
          maxWidth="2xl"
        >
          <div className="space-y-5 text-xs">
            {/* Top Metrics Strip */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 font-mono">
              <div className="p-3.5 bg-cream-50/70 rounded-xl border border-[#ede8df]">
                <div className="text-stone-500 text-[11px] font-sans font-medium">Today's Milk Supply</div>
                <div className="text-xl font-bold text-forest-950 mt-1">
                  {activeProfile.todayMilkL} L
                </div>
                <div className="text-[10px] text-stone-500 font-sans mt-0.5">
                  M: {activeProfile.morningMilkL} L / E: {activeProfile.eveningMilkL} L
                </div>
              </div>
              <div className="p-3.5 bg-cream-50/70 rounded-xl border border-[#ede8df]">
                <div className="text-stone-500 text-[11px] font-sans font-medium">Fat / SNF Quality</div>
                <div className="text-xl font-bold text-forest-900 mt-1">
                  {activeProfile.avgFat}% / {activeProfile.avgSNF}%
                </div>
                <div className="text-[10px] text-forest-700 font-sans mt-0.5 font-medium">{IS_STATIC_DEMO_MODE ? 'Sample readings' : 'Grade A Certified'}</div>
              </div>
              <div className="p-3.5 bg-sage-50/80 rounded-xl border border-sage-200">
                <div className="text-forest-950 text-[11px] font-sans font-bold">
                  {IS_STATIC_DEMO_MODE ? 'Sample payable preview' : 'Today’s Payable'}
                </div>
                <div className="text-xl font-bold text-forest-900 mt-1">
                  ₹{activeProfile.todayPayable.toLocaleString()}
                </div>
                <div className="text-[10px] text-forest-800 font-sans mt-0.5 font-semibold">
                  @ ₹{activeProfile.ratePerL}/L rate
                </div>
              </div>
              <div className="p-3.5 bg-cream-50/70 rounded-xl border border-[#ede8df]">
                <div className="text-stone-500 text-[11px] font-sans font-medium">Quality Score</div>
                <div className="text-xl font-bold text-stone-900 mt-1">
                  {activeProfile.demoPerformanceScore}/100
                </div>
                <div className="text-[10px] text-stone-500 font-sans mt-0.5">
                  Consistency rating
                </div>
              </div>
            </div>

            {/* Milk Supply History Chart */}
            <div className="p-4 bg-[#fdfcfb] rounded-2xl border border-[#ede8df] shadow-xs">
              <div className="flex items-center justify-between mb-3">
                <span className="font-bold text-forest-950">
                  Milk Supply Trend (Last 6 Days)
                </span>
                <span className="font-mono text-forest-900 font-bold bg-sage-50 px-2.5 py-0.5 rounded-full border border-sage-200">
                  {activeProfile.todayMilkL} L today
                </span>
              </div>
              <AreaTrendChart
                data={activeProfile.supplyHistory.map((s) => ({
                  label: s.date.slice(5),
                  value: s.litres,
                }))}
                primaryColor="#1b4332"
                primaryLabel="Supplied (L)"
                unit="L"
                height={120}
              />
            </div>

            {/* Bank & settlement records are not collected in the static sample. */}
            {!IS_STATIC_DEMO_MODE && <div className="p-4 bg-cream-50/70 rounded-2xl border border-[#ede8df]">
              <div className="flex items-center justify-between font-bold text-forest-950 mb-3">
                <div className="flex items-center gap-2">
                  <CreditCard className="w-4 h-4 text-forest-700" />
                  <span>Settlement Bank Account: {activeProfile.bankAccount}</span>
                </div>
                <span className="text-[10px] font-mono text-forest-900 bg-sage-50 px-2.5 py-0.5 rounded-full border border-sage-200 font-bold">
                  {activeProfile.bankAccount ? 'Bank details on file' : 'Bank details not provided'}
                </span>
              </div>
              <div className="space-y-2 font-mono text-[11px]">
                {activeProfile.paymentHistory.map((p, i) => (
                  <div
                    key={i}
                    className="flex items-center justify-between text-stone-700 border-b border-[#ede8df]/70 pb-1.5"
                  >
                    <span>
                      {p.date} · {p.method}
                    </span>
                    <span className="font-bold text-forest-900">
                      ₹{p.amount.toLocaleString()}
                    </span>
                    <span className="font-sans text-forest-800 font-bold text-[10px] bg-sage-100/70 px-2 py-0.5 rounded-md">
                      PAID
                    </span>
                  </div>
                ))}
              </div>
            </div>}

            {/* Bank-account (beneficiary) registry — server mode only.
                Only a verified active account can receive payouts; at most
                one per farmer. Account numbers are shown masked only. */}
            {!IS_STATIC_DEMO_MODE && (
              <div className="p-4 bg-[#fdfcfb] rounded-2xl border border-[#ede8df] shadow-xs space-y-3">
                <div className="flex items-center justify-between font-bold text-forest-950">
                  <div className="flex items-center gap-2">
                    <CreditCard className="w-4 h-4 text-forest-700" />
                    <span>Bank Accounts (Payout Beneficiaries)</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => activeProfile && void loadBankAccounts(activeProfile.id)}
                    disabled={bankAccountsLoading}
                    className="px-2.5 py-1 bg-[#fdfcfb] hover:bg-cream-100 text-forest-900 border border-[#ede8df] rounded-lg text-[11px] font-sans font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-60"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${bankAccountsLoading ? 'animate-spin' : ''}`} />
                    Refresh
                  </button>
                </div>
                <p className="text-[11px] text-stone-500 font-sans leading-relaxed">
                  A payout can only go to a verified active account. Verifying one account
                  deactivates any other active account for this farmer. Account numbers are
                  shown masked — the full number is never displayed.
                </p>

                {bankNotice && (
                  <div role="status" className="rounded-xl border border-sage-200 bg-sage-50 p-3 text-xs text-forest-900 font-sans">
                    {bankNotice}
                  </div>
                )}
                {bankAccountsError && (
                  <div role="alert" className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                    <span>{bankAccountsError}</span>
                  </div>
                )}

                {bankAccountsLoading ? (
                  <div className="flex items-center gap-2 text-xs text-stone-500 font-sans py-2">
                    <Loader2 className="w-4 h-4 animate-spin" /> Loading bank accounts…
                  </div>
                ) : bankAccounts.length === 0 ? (
                  <p className="text-xs text-stone-400 font-sans py-1">No bank accounts registered for this farmer yet.</p>
                ) : (
                  <div className="space-y-2">
                    {bankAccounts.map((a) => (
                      <div key={a.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#ede8df] bg-cream-50/70 px-3 py-2.5">
                        <div className="min-w-0">
                          <div className="font-sans font-bold text-forest-950 truncate">{a.accountHolderName}</div>
                          <div className="font-mono text-[11px] text-stone-600">
                            {a.accountNumberMasked} · {a.ifscCode}
                          </div>
                          <div className="text-[10px] text-stone-500 font-sans mt-0.5">
                            {a.verificationStatus === 'Verified' && a.verifiedBy ? `Verified by ${a.verifiedBy}${a.verifiedAt ? ` · ${String(a.verifiedAt).slice(0, 10)}` : ''}` : a.rejectionReason || ''}
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <StatusBadge status={!a.isActive ? 'Inactive' : a.verificationStatus === 'Verified' ? 'Active' : a.verificationStatus === 'Rejected' ? 'Inactive' : 'Under Review'} size="sm" />
                          {!a.isActive && (
                            <span className="text-[10px] font-sans font-semibold text-stone-500 bg-[#f8f7f4] border border-[#ede8df] rounded-md px-2 py-0.5">Deactivated</span>
                          )}
                          {canManageBankAccounts && (
                            <>
                              {!(a.verificationStatus === 'Verified' && a.isActive) && (
                                <button
                                  type="button"
                                  onClick={() => void handleBankAccountAction(a.id, 'verify')}
                                  disabled={bankBusy}
                                  className="px-2.5 py-1 bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 text-white rounded-lg text-[11px] font-sans font-semibold flex items-center gap-1 cursor-pointer"
                                >
                                  <Check className="w-3 h-3" /> Verify
                                </button>
                              )}
                              {a.isActive && (
                                <button
                                  type="button"
                                  onClick={() => void handleBankAccountAction(a.id, 'deactivate')}
                                  disabled={bankBusy}
                                  className="px-2.5 py-1 bg-white hover:bg-rose-50 disabled:opacity-60 text-rose-700 border border-rose-200 rounded-lg text-[11px] font-sans font-semibold flex items-center gap-1 cursor-pointer"
                                >
                                  <X className="w-3 h-3" /> Deactivate
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {canManageBankAccounts ? (
                  <form onSubmit={handleAddBankAccount} className="rounded-xl border border-[#ede8df] bg-cream-50/70 p-3 space-y-2.5">
                    <div className="text-xs font-bold text-forest-950 font-sans">Add a bank account</div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                      <div>
                        <label className="block text-[11px] font-semibold text-stone-700 mb-1">Account holder name</label>
                        <input
                          type="text"
                          required
                          maxLength={100}
                          placeholder="As on the bank account"
                          value={newHolderName}
                          onChange={(e) => setNewHolderName(e.target.value)}
                          className="w-full bg-white border border-[#ede8df] rounded-xl px-3 py-2 text-xs text-stone-900 outline-none focus:border-forest-600"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-semibold text-stone-700 mb-1">Account number (9–18 digits)</label>
                        <input
                          type="text"
                          required
                          inputMode="numeric"
                          pattern="[0-9 ]{9,18}"
                          placeholder="e.g. 123456789012"
                          value={newAccountNumber}
                          onChange={(e) => setNewAccountNumber(e.target.value)}
                          className="w-full bg-white border border-[#ede8df] rounded-xl px-3 py-2 text-xs text-stone-900 outline-none focus:border-forest-600 font-mono"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-semibold text-stone-700 mb-1">IFSC</label>
                        <input
                          type="text"
                          required
                          maxLength={11}
                          placeholder="SBIN0123456"
                          value={newIfsc}
                          onChange={(e) => setNewIfsc(e.target.value.toUpperCase())}
                          className="w-full bg-white border border-[#ede8df] rounded-xl px-3 py-2 text-xs text-stone-900 outline-none focus:border-forest-600 font-mono uppercase"
                        />
                      </div>
                    </div>
                    <div className="flex items-center justify-end">
                      <button
                        type="submit"
                        disabled={bankBusy}
                        className="px-4 py-2 bg-forest-800 hover:bg-forest-900 disabled:opacity-60 text-white rounded-xl text-xs font-semibold cursor-pointer"
                      >
                        {bankBusy ? <span className="inline-flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Saving…</span> : 'Add Account (Unverified)'}
                      </button>
                    </div>
                  </form>
                ) : (
                  <p className="text-[11px] text-stone-500 font-sans">
                    Adding, verifying or deactivating accounts needs a Finance Manager or CEO role.
                  </p>
                )}
              </div>
            )}

            <div className="flex items-center justify-between pt-3 border-t border-[#ede8df]">
              <button
                onClick={() => {
                  import('../services/pdfGenerator').then(({ pdfGenerator }) => {
                    pdfGenerator.generateFarmerPassbookPDF(activeProfile, collectionsList, settings);
                  });
                }}
                disabled={IS_STATIC_DEMO_MODE}
                title={IS_STATIC_DEMO_MODE ? 'Financial passbook export is unavailable in this browser-only demo.' : undefined}
                className="px-4 py-2 bg-forest-800 hover:bg-forest-900 text-white rounded-xl text-xs font-semibold flex items-center gap-2 cursor-pointer shadow-xs shadow-forest-950/20 transition-all duration-150 active:scale-98"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{IS_STATIC_DEMO_MODE ? 'Passbook PDF unavailable in demo' : 'Download Monthly Passbook PDF'}</span>
              </button>
              <button
                onClick={() => setActiveProfile(null)}
                className="px-4 py-2 bg-cream-100 hover:bg-cream-200 text-stone-800 rounded-xl text-xs font-semibold cursor-pointer transition-colors"
              >
                Close Ledger
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* 6. ADD FARMER MODAL */}
      <Modal
        isOpen={isAddModalOpen}
        onClose={() => setIsAddModalOpen(false)}
        title={translate(language, 'Register New Milk Producer')}
        subtitle={IS_STATIC_DEMO_MODE ? 'Create a synthetic sample profile. Personal and bank details are not collected.' : 'Create a farmer profile for the cooperative. Bank details are optional.'}
        maxWidth="md"
      >
        <form onSubmit={handleCreateFarmer} className="space-y-4">
          {farmerError && (
            <div role="alert" className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{farmerError}</span>
            </div>
          )}
          <div>
            <label className="block text-xs font-semibold text-stone-700 mb-1.5">
              {translate(language, 'Farmer Full Name')}
            </label>
            <input
              type="text"
              required
              placeholder="e.g. Sanjaybhai Patel"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              className="w-full bg-[#faf8f5] border border-[#ede8df] rounded-xl px-3.5 py-2 text-xs text-stone-900 outline-none focus:border-forest-600 focus:bg-white shadow-2xs"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-stone-700 mb-1.5">
                {translate(language, 'Village Cluster')}
              </label>
              <input
                type="text"
                required
                value={newVillage}
                onChange={(e) => setNewVillage(e.target.value)}
                className="w-full bg-[#faf8f5] border border-[#ede8df] rounded-xl px-3.5 py-2 text-xs text-stone-900 outline-none focus:border-forest-600 focus:bg-white shadow-2xs cursor-pointer"
                placeholder="Village or collection centre"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-stone-700 mb-1.5">{translate(language, 'Cattle Count')}</label>
              <input
                type="number"
                min="0"
                max="500"
                step="1"
                required
                value={newCattle}
                onChange={(e) => setNewCattle(e.target.value)}
                className="w-full bg-[#faf8f5] border border-[#ede8df] rounded-xl px-3.5 py-2 text-xs text-stone-900 outline-none focus:border-forest-600 focus:bg-white shadow-2xs"
              />
            </div>
          </div>

          {!IS_STATIC_DEMO_MODE && <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-stone-700 mb-1.5">
                {translate(language, 'Phone / Mobile')}
              </label>
              <input
                type="tel"
                required
                value={newPhone}
                onChange={(e) => setNewPhone(e.target.value)}
                className="w-full bg-[#faf8f5] border border-[#ede8df] rounded-xl px-3.5 py-2 text-xs text-stone-900 outline-none focus:border-forest-600 focus:bg-white shadow-2xs"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-stone-700 mb-1.5">{translate(language, 'Bank Account')}</label>
              <input
                type="text"
                value={newBank}
                onChange={(e) => setNewBank(e.target.value)}
                className="w-full bg-[#faf8f5] border border-[#ede8df] rounded-xl px-3.5 py-2 text-xs text-stone-900 outline-none focus:border-forest-600 focus:bg-white shadow-2xs"
              />
            </div>
          </div>}

          <div className="flex items-center justify-end gap-3 pt-3 border-t border-[#ede8df]">
            <button
              type="button"
              onClick={() => setIsAddModalOpen(false)}
              className="px-4 py-2 text-xs text-stone-600 hover:text-stone-900 cursor-pointer font-medium"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSavingFarmer}
              className="px-4 py-2 bg-forest-800 hover:bg-forest-900 disabled:opacity-60 text-white rounded-xl text-xs font-semibold shadow-xs shadow-forest-950/20 cursor-pointer active:scale-98"
            >
              {isSavingFarmer ? <span className="inline-flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" />{translate(language, 'Saving…')}</span> : translate(language, 'Save Farmer')}
            </button>
          </div>
        </form>
      </Modal>
    </PageContainer>
  );
};
