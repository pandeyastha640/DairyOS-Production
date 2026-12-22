import React, { useEffect, useState } from 'react';
import { Modal } from '../common/Modal';
import { Printer, CheckCircle, Truck, FileText, QrCode, Building2, ShieldCheck, Download } from 'lucide-react';
import { api } from '../../services/api';
import { IS_STATIC_DEMO_MODE } from '../../config/demo';
import { useDairyERP } from '../../context/DairyERPContext';

// D7 — roles allowed to record GST portal-issued numbers (mirrors the
// server guard in server/src/routes/sales.ts; the server enforces it).
const PORTAL_NUMBER_ROLES = ['Finance Manager', 'CEO', 'Admin'] as const;

interface GSTInvoiceModalProps {
  isOpen: boolean;
  onClose: () => void;
  invoiceData: any;
  onOrderDispatched?: (orderNumber: string, status: string) => void;
}

// Convert numbers to Indian Rupees words
function numberToWordsINR(num: number): string {
  const a = [
    '', 'One ', 'Two ', 'Three ', 'Four ', 'Five ', 'Six ', 'Seven ', 'Eight ', 'Nine ', 'Ten ',
    'Eleven ', 'Twelve ', 'Thirteen ', 'Fourteen ', 'Fifteen ', 'Sixteen ', 'Seventeen ', 'Eighteen ', 'Nineteen '
  ];
  const b = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

  const n = ('000000000' + Math.floor(num)).substr(-9).match(/^(\d{2})(\d{2})(\d{2})(\d{1})(\d{2})$/);
  if (!n) return '';
  let str = '';
  str += Number(n[1]) !== 0 ? (a[Number(n[1])] || b[Number(n[1][0])] + ' ' + a[Number(n[1][1])]) + 'Crore ' : '';
  str += Number(n[2]) !== 0 ? (a[Number(n[2])] || b[Number(n[2][0])] + ' ' + a[Number(n[2][1])]) + 'Lakh ' : '';
  str += Number(n[3]) !== 0 ? (a[Number(n[3])] || b[Number(n[3][0])] + ' ' + a[Number(n[3][1])]) + 'Thousand ' : '';
  str += Number(n[4]) !== 0 ? (a[Number(n[4])] || b[Number(n[4][0])] + ' ' + a[Number(n[4][1])]) + 'Hundred ' : '';
  str += Number(n[5]) !== 0 ? (str !== '' ? 'and ' : '') + (a[Number(n[5])] || b[Number(n[5][0])] + ' ' + a[Number(n[5][1])]) : '';
  return str.trim() ? str.trim() + ' Rupees Only' : 'Zero Rupees Only';
}

export const GSTInvoiceModal: React.FC<GSTInvoiceModalProps> = ({
  isOpen,
  onClose,
  invoiceData,
  onOrderDispatched,
}) => {
  const [copyType, setCopyType] = useState<'Original' | 'Duplicate' | 'Triplicate'>('Original');
  const [isDispatching, setIsDispatching] = useState(false);
  const [vehicleNumber, setVehicleNumber] = useState(IS_STATIC_DEMO_MODE ? 'Sample vehicle' : '');
  const [driverName, setDriverName] = useState(IS_STATIC_DEMO_MODE ? 'Sample driver' : '');
  const [dispatchSuccess, setDispatchSuccess] = useState(false);
  const [dispatchError, setDispatchError] = useState<string | null>(null);
  const { currentRole } = useDairyERP();
  const canRecordPortalNumbers = (PORTAL_NUMBER_ROLES as readonly string[]).includes(currentRole);

  // D7 — portal-issued GST numbers for this invoice (from the server
  // invoice payload; null until an authorised user records the number
  // the GST portal issued). Local state mirrors the payload so a save
  // updates the display at once; it re-syncs whenever another order's
  // invoice is opened.
  const [portalNumbers, setPortalNumbers] = useState({
    ewayBillNo: invoiceData?.portalNumbers?.ewayBillNo ?? null,
    ewayBillDate: invoiceData?.portalNumbers?.ewayBillDate ?? null,
    einvoiceIrn: invoiceData?.portalNumbers?.einvoiceIrn ?? null,
    einvoiceAckNo: invoiceData?.portalNumbers?.einvoiceAckNo ?? null,
    einvoiceAckDate: invoiceData?.portalNumbers?.einvoiceAckDate ?? null,
  });
  const [portalForm, setPortalForm] = useState({
    ewayBillNo: '', ewayBillDate: '', einvoiceIrn: '', einvoiceAckNo: '', einvoiceAckDate: '',
  });
  const [isSavingPortalNumbers, setIsSavingPortalNumbers] = useState(false);
  const [portalSaveError, setPortalSaveError] = useState<string | null>(null);
  const [portalSaveSuccess, setPortalSaveSuccess] = useState(false);

  useEffect(() => {
    setPortalNumbers({
      ewayBillNo: invoiceData?.portalNumbers?.ewayBillNo ?? null,
      ewayBillDate: invoiceData?.portalNumbers?.ewayBillDate ?? null,
      einvoiceIrn: invoiceData?.portalNumbers?.einvoiceIrn ?? null,
      einvoiceAckNo: invoiceData?.portalNumbers?.einvoiceAckNo ?? null,
      einvoiceAckDate: invoiceData?.portalNumbers?.einvoiceAckDate ?? null,
    });
    setPortalForm({ ewayBillNo: '', ewayBillDate: '', einvoiceIrn: '', einvoiceAckNo: '', einvoiceAckDate: '' });
    setPortalSaveError(null);
    setPortalSaveSuccess(false);
    // Re-sync when a different order's invoice is opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invoiceData?.orderNumber, invoiceData?.invoiceNumber]);

  if (!invoiceData) return null;

  const {
    invoiceNumber,
    invoiceDate,
    seller,
    buyer,
    lineItems = [],
    totals = {},
  } = invoiceData;

  const isInterState = invoiceData.taxTreatment === 'inter-state';
  // Tax rates come from the server invoice payload (per-line rates), never
  // hard-coded here. The old 2.5% CGST/SGST headers and the fabricated
  // e-way bill number are gone: an e-way bill is NEVER invented — it must
  // be obtained from the GST portal.
  const firstLine = lineItems[0] || {};
  const cgstRateLabel =
    firstLine.cgstRatePct != null ? `${firstLine.cgstRatePct}%` : '—';
  const sgstRateLabel =
    firstLine.sgstRatePct != null ? `${firstLine.sgstRatePct}%` : '—';
  const igstRateLabel =
    firstLine.igstRatePct != null ? `${firstLine.igstRatePct}%` : '—';
  const isEWayBillRequired = (totals.grandTotalINR || 0) >= 50000;
  const handlePrint = () => window.print();

  if (IS_STATIC_DEMO_MODE) {
    const sampleItem = lineItems[0] || {};
    return (
      <Modal isOpen={isOpen} onClose={onClose} title="Sample Order Summary" subtitle="SAMPLE DEMO — NOT A TAX INVOICE. No tax registration, e-way bill, dispatch, or legal status is represented." maxWidth="lg">
        <div className="space-y-4 rounded-xl border-2 border-dashed border-amber-400 bg-amber-50 p-5 text-stone-800">
          <span className="inline-block rounded bg-amber-200 px-3 py-1 text-xs font-black text-amber-950">SAMPLE DEMO — NOT A TAX INVOICE</span>
          <div className="grid grid-cols-2 gap-3 rounded-lg bg-white p-4 text-sm">
            <span>Sample order</span><strong>{invoiceData.orderNumber || invoiceNumber}</strong>
            <span>Date</span><strong>{invoiceDate}</strong>
            <span>Sample customer</span><strong>{buyer?.customerName || 'Sample customer'}</strong>
            <span>Product</span><strong>{sampleItem.description || 'Sample product'}</strong>
            <span>Quantity</span><strong>{sampleItem.quantity ?? '—'}</strong>
            <span>Sample unit price</span><strong>₹{Number(sampleItem.unitRate || 0).toLocaleString('en-IN')}</strong>
            <span>Sample order total</span><strong>₹{Number(totals.grandTotalINR || 0).toLocaleString('en-IN')}</strong>
          </div>
          <p className="text-xs">Sample arithmetic only. No tax treatment, legal invoice, bank details, or shipment is represented.</p>
          <div className="flex flex-wrap gap-2 print:hidden">
            <button type="button" onClick={handlePrint} className="min-h-10 rounded-lg bg-[#1b4332] px-4 font-semibold text-white"><Printer className="mr-2 inline h-4 w-4" />Print sample summary</button>
            <button type="button" onClick={onClose} className="min-h-10 rounded-lg border border-stone-300 bg-white px-4 font-semibold">Close</button>
          </div>
        </div>
      </Modal>
    );
  }

  const handleDispatch = async () => {
    if (IS_STATIC_DEMO_MODE) {
      setDispatchError('Dispatch is unavailable in this browser-only demo. No gate pass or shipment was created.');
      return;
    }
    setIsDispatching(true);
    setDispatchError(null);
    const orderNumberToDispatch =
      invoiceData.orderNumber ||
      (invoiceNumber ? (invoiceNumber.startsWith('INV-') ? invoiceNumber.replace('INV-', '') : invoiceNumber) : 'SO-2026-1001');

    try {
      await api.sales.dispatch(orderNumberToDispatch, { vehicleNumber, driverName });
    } catch (err: any) {
      setDispatchError(err?.message || 'The server did not confirm dispatch.');
      return;
    } finally {
      setIsDispatching(false);
    }
    setDispatchSuccess(true);
    if (onOrderDispatched) onOrderDispatched(orderNumberToDispatch, 'Dispatched / In Transit');
    setTimeout(() => setDispatchSuccess(false), 4000);
  };

  // D7 — save portal-issued numbers typed in by an authorised user. The
  // ERP generates none of these: each value is stored exactly as typed,
  // after the user obtained it from the GST portal.
  const handleSavePortalNumbers = async () => {
    if (IS_STATIC_DEMO_MODE) {
      setPortalSaveError('Portal numbers cannot be recorded in this browser-only demo.');
      return;
    }
    const orderNumberToUpdate =
      invoiceData.orderNumber ||
      (invoiceNumber ? (invoiceNumber.startsWith('INV-') ? invoiceNumber.replace('INV-', '') : invoiceNumber) : '');
    if (!orderNumberToUpdate) {
      setPortalSaveError('Could not determine the order for this invoice.');
      return;
    }
    const body: Record<string, string> = {};
    (['ewayBillNo', 'ewayBillDate', 'einvoiceIrn', 'einvoiceAckNo', 'einvoiceAckDate'] as const).forEach((field) => {
      const value = portalForm[field].trim();
      if (value) body[field] = value;
    });
    if (Object.keys(body).length === 0) {
      setPortalSaveError('Enter at least one portal-issued number — e-way bill no., e-invoice IRN or acknowledgement no. — exactly as the GST portal issued it.');
      return;
    }
    setIsSavingPortalNumbers(true);
    setPortalSaveError(null);
    setPortalSaveSuccess(false);
    try {
      const res = await api.sales.updatePortalNumbers(orderNumberToUpdate, body);
      const saved = res?.data?.portalNumbers;
      if (saved) {
        setPortalNumbers({
          ewayBillNo: saved.ewayBillNo ?? null,
          ewayBillDate: saved.ewayBillDate ?? null,
          einvoiceIrn: saved.einvoiceIrn ?? null,
          einvoiceAckNo: saved.einvoiceAckNo ?? null,
          einvoiceAckDate: saved.einvoiceAckDate ?? null,
        });
      }
      setPortalForm({ ewayBillNo: '', ewayBillDate: '', einvoiceIrn: '', einvoiceAckNo: '', einvoiceAckDate: '' });
      setPortalSaveSuccess(true);
      setTimeout(() => setPortalSaveSuccess(false), 4000);
    } catch (err: any) {
      setPortalSaveError(err?.message || 'The server did not record the portal numbers.');
    } finally {
      setIsSavingPortalNumbers(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="GST Tax Invoice"
      subtitle="GST treatment UNVERIFIED — confirm with your CA before issuing this as a tax invoice."
      maxWidth="3xl"
    >
      <div className="space-y-4">
        {/* GST UNVERIFIED banner (server mode): the figures come from */}
        {/* SystemSetting rates and have not been verified for compliance. */}
        <div role="alert" className="p-3 bg-amber-50 border border-amber-300 text-amber-900 rounded-lg text-xs font-semibold">
          GST treatment unverified — rates, HSN codes and place of supply must be confirmed with a Chartered Accountant before this invoice is issued. No GST compliance is claimed.
        </div>
        {/* Action Header Ribbon (Hidden during print) */}
        <div className="print:hidden flex flex-wrap items-center justify-between gap-3 p-3 bg-[#0d1117] border border-[#30363d] rounded-lg">
          {/* Copy Selector */}
          <div className="flex items-center gap-2 text-xs">
            <span className="text-[#8b949e] font-medium">Invoice Copy:</span>
            <div className="flex bg-[#161b22] border border-[#30363d] rounded p-0.5">
              {(['Original', 'Duplicate', 'Triplicate'] as const).map((copy) => (
                <button
                  key={copy}
                  onClick={() => setCopyType(copy)}
                  className={`px-2.5 py-1 text-xs rounded transition-colors ${
                    copyType === copy
                      ? 'bg-[#388bfd] text-white font-semibold'
                      : 'text-[#8b949e] hover:text-[#f0f6fc]'
                  }`}
                >
                  {copy === 'Original' ? 'Original (Buyer)' : copy === 'Duplicate' ? 'Duplicate (Transporter)' : 'Triplicate (Supplier)'}
                </button>
              ))}
            </div>
          </div>

          {/* Action Buttons */}
          <div className="flex items-center gap-2">
            <button
              onClick={() => {
                const lineItem = invoiceData.lineItems?.[0] || {};
                const order: any = {
                  orderNumber: invoiceData.invoiceNumber || 'INV-20261011',
                  date: invoiceData.invoiceDate,
                  customerName: invoiceData.buyer?.tradeName || 'Distributor Account',
                  channel: 'Wholesale & Retail Network',
                  product: lineItem.description || 'Full Cream Milk 1L Pouch',
                  quantityUnits: lineItem.quantityUnits || 500,
                  unitRate: lineItem.unitRate || 64,
                  totalAmount: invoiceData.totals?.grandTotalINR || 32000,
                  // D7 — recorded portal-issued numbers, so the PDF prints
                  // them when present (never a fabricated number).
                  ewayBillNo: portalNumbers.ewayBillNo,
                  ewayBillDate: portalNumbers.ewayBillDate,
                  einvoiceIrn: portalNumbers.einvoiceIrn,
                  einvoiceAckNo: portalNumbers.einvoiceAckNo,
                  einvoiceAckDate: portalNumbers.einvoiceAckDate,
                };
                if (IS_STATIC_DEMO_MODE) return;
                const settings: any = {
                  orgName: invoiceData.seller?.legalName || 'DairyOS Operational Cooperative Ltd.',
                  fssaiLicense: invoiceData.seller?.fssaiNumber || '',
                  gstin: invoiceData.seller?.gstin || '',
                  headOffice: invoiceData.seller?.plantAddress || '',
                };
                import('../../services/pdfGenerator').then(({ pdfGenerator }) => {
                  pdfGenerator.generateGSTInvoicePDF(order, settings);
                });
              }}
              disabled={IS_STATIC_DEMO_MODE}
              title={IS_STATIC_DEMO_MODE ? 'PDF tax invoice generation is unavailable for sample orders.' : undefined}
              className="px-3 py-1.5 bg-[#1f6feb] hover:bg-[#388bfd] text-white text-xs font-semibold rounded flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Download Vector PDF</span>
            </button>
            <button
              onClick={handlePrint}
              className="px-3 py-1.5 bg-[#238636] hover:bg-[#2ea043] text-white text-xs font-semibold rounded flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>Print Browser</span>
            </button>
          </div>
        </div>

        {/* PRINTABLE INVOICE PAPER (Styled like physical commercial stationery) */}
        <div className="bg-white text-slate-900 p-6 rounded-lg shadow-sm font-sans border border-slate-300 text-[11px] leading-tight printable-invoice">
          {/* Top Banner */}
          <div className="flex items-start justify-between border-b-2 border-slate-900 pb-3 mb-3">
            <div>
              <div className="flex items-center gap-2">
                <span className="text-xl font-black tracking-tight text-blue-900">DairyOS</span>
                <span className="text-xs font-bold uppercase tracking-wider text-slate-500 border-l border-slate-300 pl-2">
                  Operational Cooperative
                </span>
              </div>
              <p className="font-bold text-sm text-slate-900 mt-1">{seller?.legalName}</p>
              <p className="text-slate-600">{seller?.plantAddress}</p>
              {!IS_STATIC_DEMO_MODE && <p className="text-slate-600 font-mono text-[10px] mt-0.5">
                GSTIN: <span className="font-bold text-slate-900">{seller?.gstin}</span> | FSSAI Lic: <span className="font-bold text-slate-900">{seller?.fssaiLicense}</span> | Phone: {seller?.contact}
              </p>}
            </div>

            <div className="text-right">
              <span className="inline-block bg-blue-900 text-white font-black text-xs px-3 py-1 uppercase tracking-wider rounded">
                {IS_STATIC_DEMO_MODE ? 'SAMPLE DEMO — NOT A TAX INVOICE' : 'TAX INVOICE'}
              </span>
              <p className="text-[10px] font-bold text-slate-600 uppercase mt-1">
                {copyType === 'Original' ? 'Original for Recipient' : copyType === 'Duplicate' ? 'Duplicate for Transporter' : 'Triplicate for Supplier'}
              </p>
              <div className="mt-2 text-right font-mono text-[10px]">
                <p>Invoice No: <span className="font-bold text-slate-900 text-xs">{invoiceNumber}</span></p>
                <p>Invoice Date: <span className="font-bold text-slate-900">{invoiceDate}</span></p>
                <p>Place of Supply: <span className="font-bold text-slate-900">{buyer?.placeOfSupply || invoiceData.placeOfSupply || 'Not configured'}</span></p>
                <p>Reverse Charge: <span className="font-bold text-slate-900">No</span></p>
              </div>
            </div>
          </div>

          {/* E-Way Bill notice (if >= 50,000): no number is ever invented. */}
          {/* An e-way bill must be generated on the GST portal. When the */}
          {/* portal-issued number has been recorded (D7), it is shown here. */}
          {isEWayBillRequired && !IS_STATIC_DEMO_MODE && (
            <div className="bg-amber-50 border border-amber-300 rounded p-2 mb-3 flex items-center justify-between text-[10px]">
              <div className="flex items-center gap-2 text-amber-900">
                <Truck className="w-4 h-4 text-amber-700" />
                <span>
                  {portalNumbers.ewayBillNo ? (
                    <><strong>E-Way Bill No: {portalNumbers.ewayBillNo}</strong>{portalNumbers.ewayBillDate ? ` (dated ${portalNumbers.ewayBillDate})` : ''} — as issued by the GST portal and recorded in the ERP.</>
                  ) : (
                    <><strong>E-Way Bill: NOT GENERATED</strong> — this order is above ₹50,000, so an e-way bill is required. Obtain it from the GST portal before dispatch; no number is shown here because none has been generated.</>
                  )}
                </span>
              </div>
              <div className="flex items-center gap-3 text-amber-800">
                <span>Vehicle: <strong>{vehicleNumber || 'Not recorded'}</strong></span>
              </div>
            </div>
          )}

          {/* D7 — Portal-issued numbers (from the GST portal — the ERP */}
          {/* generates none). Shows the stored values when present, */}
          {/* otherwise NOT GENERATED. Authorised roles (Finance Manager / */}
          {/* CEO / Admin) can record the numbers the portal issued; the */}
          {/* edit form is hidden on print. */}
          {!IS_STATIC_DEMO_MODE && (
            <div className="border border-slate-300 rounded p-3 mb-3 bg-slate-50">
              <p className="font-bold uppercase text-[10px] text-slate-500 mb-1">Portal-issued numbers (from the GST portal — the ERP generates none)</p>
              <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-[10px] text-slate-700">
                <p>E-Way Bill No: <strong className="text-slate-900 font-mono">{portalNumbers.ewayBillNo || 'NOT GENERATED — obtain from the GST portal'}</strong></p>
                <p>E-Way Bill Date: <strong className="text-slate-900 font-mono">{portalNumbers.ewayBillDate || '—'}</strong></p>
                <p>E-Invoice IRN: <strong className="text-slate-900 font-mono">{portalNumbers.einvoiceIrn || 'NOT GENERATED — obtain from the GST portal'}</strong></p>
                <p>E-Invoice Ack No: <strong className="text-slate-900 font-mono">{portalNumbers.einvoiceAckNo || '—'}</strong></p>
                <p>E-Invoice Ack Date: <strong className="text-slate-900 font-mono">{portalNumbers.einvoiceAckDate || '—'}</strong></p>
              </div>
              {canRecordPortalNumbers ? (
                <div className="print:hidden mt-2 pt-2 border-t border-slate-200">
                  <p className="text-[10px] text-slate-600 mb-1.5">Record numbers exactly as the GST portal issued them. The ERP generates no e-way bill number, IRN or acknowledgement number.</p>
                  <div className="grid grid-cols-2 gap-2">
                    <label className="text-[10px] text-slate-600">E-Way Bill No
                      <input type="text" value={portalForm.ewayBillNo} onChange={(e) => setPortalForm({ ...portalForm, ewayBillNo: e.target.value })} placeholder="As issued by the GST portal" className="mt-0.5 w-full rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-900 font-mono" />
                    </label>
                    <label className="text-[10px] text-slate-600">E-Way Bill Date
                      <input type="text" value={portalForm.ewayBillDate} onChange={(e) => setPortalForm({ ...portalForm, ewayBillDate: e.target.value })} placeholder="e.g. 2026-12-21" className="mt-0.5 w-full rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-900 font-mono" />
                    </label>
                    <label className="text-[10px] text-slate-600">E-Invoice IRN
                      <input type="text" value={portalForm.einvoiceIrn} onChange={(e) => setPortalForm({ ...portalForm, einvoiceIrn: e.target.value })} placeholder="As issued by the GST portal" className="mt-0.5 w-full rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-900 font-mono" />
                    </label>
                    <label className="text-[10px] text-slate-600">E-Invoice Ack No
                      <input type="text" value={portalForm.einvoiceAckNo} onChange={(e) => setPortalForm({ ...portalForm, einvoiceAckNo: e.target.value })} placeholder="As issued by the GST portal" className="mt-0.5 w-full rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-900 font-mono" />
                    </label>
                    <label className="text-[10px] text-slate-600">E-Invoice Ack Date
                      <input type="text" value={portalForm.einvoiceAckDate} onChange={(e) => setPortalForm({ ...portalForm, einvoiceAckDate: e.target.value })} placeholder="e.g. 2026-12-21" className="mt-0.5 w-full rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-900 font-mono" />
                    </label>
                  </div>
                  <div className="mt-2 flex items-center gap-2">
                    <button
                      type="button"
                      onClick={handleSavePortalNumbers}
                      disabled={isSavingPortalNumbers}
                      className="px-3 py-1.5 bg-[#1f6feb] hover:bg-[#388bfd] text-white text-xs font-semibold rounded transition-colors cursor-pointer disabled:opacity-50"
                    >
                      {isSavingPortalNumbers ? 'Saving…' : 'Save portal numbers'}
                    </button>
                    {portalSaveSuccess && <span role="status" className="text-xs font-semibold text-emerald-700">Portal numbers recorded.</span>}
                  </div>
                  {portalSaveError && <p role="alert" className="mt-1.5 text-xs text-rose-700">{portalSaveError}</p>}
                </div>
              ) : (
                <p className="print:hidden mt-2 pt-2 border-t border-slate-200 text-[10px] text-slate-500">Only a Finance Manager, CEO or Admin can record portal-issued numbers.</p>
              )}
            </div>
          )}

          {/* Parties Grid */}
          <div className="grid grid-cols-2 gap-4 border border-slate-300 rounded p-3 mb-3 bg-slate-50">
            <div>
              <p className="font-bold uppercase text-[10px] text-slate-500 mb-1">Details of Receiver / Billed To:</p>
              <p className="font-bold text-slate-900 text-xs">{buyer?.customerName}</p>
              <p className="text-slate-600">Distribution Channel: <strong className="text-slate-900">{buyer?.channel}</strong></p>
              <p className="text-slate-600">State / Code: <strong className="text-slate-900">{buyer?.state ? `${buyer.state}${buyer?.stateCode ? ` (${buyer.stateCode})` : ''}` : 'Not configured'}</strong></p>
            </div>
            <div>
              <p className="font-bold uppercase text-[10px] text-slate-500 mb-1">Details of Consignee / Shipped To:</p>
              <p className="font-bold text-slate-900 text-xs">{buyer?.customerName}</p>
              <p className="text-slate-600">Delivery Address: Not recorded</p>
              <p className="text-slate-600">Dispatch Vehicle: <strong className="text-slate-900">{vehicleNumber} ({driverName})</strong></p>
            </div>
          </div>

          {/* Line Items Table */}
          <table className="w-full border-collapse border border-slate-300 text-left mb-3">
            <thead>
              <tr className="bg-slate-200 text-slate-800 text-[10px] font-bold uppercase">
                <th className="border border-slate-300 p-1.5 text-center w-8">#</th>
                <th className="border border-slate-300 p-1.5">Description of Goods</th>
                <th className="border border-slate-300 p-1.5 text-center w-16">HSN</th>
                <th className="border border-slate-300 p-1.5 text-right w-16">Qty</th>
                <th className="border border-slate-300 p-1.5 text-right w-16">Rate (₹)</th>
                <th className="border border-slate-300 p-1.5 text-right w-20">Taxable Val</th>
                <th className="border border-slate-300 p-1.5 text-right w-16">{isInterState ? `IGST (${igstRateLabel})` : `CGST (${cgstRateLabel})`}</th>
                <th className="border border-slate-300 p-1.5 text-right w-16">{isInterState ? '—' : `SGST (${sgstRateLabel})`}</th>
                <th className="border border-slate-300 p-1.5 text-right w-20">Total (₹)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {lineItems.map((item: any, idx: number) => (
                <tr key={idx} className="hover:bg-slate-50 font-mono">
                  <td className="border border-slate-300 p-1.5 text-center text-slate-600">{idx + 1}</td>
                  <td className="border border-slate-300 p-1.5 font-sans font-semibold text-slate-900">
                    {item.description}
                  </td>
                  <td className="border border-slate-300 p-1.5 text-center text-slate-700">{item.hsnCode}</td>
                  <td className="border border-slate-300 p-1.5 text-right">{item.quantity}</td>
                  <td className="border border-slate-300 p-1.5 text-right">₹{item.unitRate?.toFixed(2)}</td>
                  <td className="border border-slate-300 p-1.5 text-right font-bold">₹{item.taxableValue?.toLocaleString()}</td>
                  <td className="border border-slate-300 p-1.5 text-right text-slate-700">₹{(isInterState ? item.igstAmount : item.cgstAmount)?.toFixed(2)}</td>
                  <td className="border border-slate-300 p-1.5 text-right text-slate-700">{isInterState ? '—' : `₹${item.sgstAmount?.toFixed(2)}`}</td>
                  <td className="border border-slate-300 p-1.5 text-right font-bold text-slate-900">₹{item.grossAmount?.toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="bg-slate-100 font-bold border-t-2 border-slate-900 text-[10px]">
                <td colSpan={5} className="border border-slate-300 p-1.5 text-right uppercase">Total:</td>
                <td className="border border-slate-300 p-1.5 text-right font-mono">₹{totals.taxableSubtotal?.toLocaleString()}</td>
                <td className="border border-slate-300 p-1.5 text-right font-mono">₹{(isInterState ? totals.igstTotal : totals.cgstTotal)?.toLocaleString()}</td>
                <td className="border border-slate-300 p-1.5 text-right font-mono">{isInterState ? '—' : `₹${totals.sgstTotal?.toLocaleString()}`}</td>
                <td className="border border-slate-300 p-1.5 text-right font-mono text-xs text-blue-900">₹{totals.grandTotalINR?.toLocaleString()}</td>
              </tr>
            </tfoot>
          </table>

          {/* Amount in words and Bank details */}
          <div className="grid grid-cols-2 gap-4 border border-slate-300 rounded p-2.5 mb-3 text-[10px]">
            <div>
              <p className="font-bold uppercase text-slate-500 mb-0.5">Total Amount in Words:</p>
              <p className="font-bold text-slate-900 italic text-[11px]">{numberToWordsINR(totals.grandTotalINR || 0)}</p>
              <div className="mt-2 text-slate-600">
                {IS_STATIC_DEMO_MODE
                  ? <p><strong>Payment:</strong> Demo preview only. No funds or bank details are involved.</p>
                  : <p><strong>Payment terms:</strong> Refer to the organization’s approved payment instructions.</p>}
              </div>
            </div>

            <div className="text-right flex flex-col justify-between">
              <div className="flex justify-end items-center gap-2">
                <div className="text-right">
                  <p className="font-bold text-slate-900">{IS_STATIC_DEMO_MODE ? 'Sample preview' : 'GST Invoice Verification'}</p>
                  <p className="text-[9px] text-slate-500">{IS_STATIC_DEMO_MODE ? 'No digital signature or verification exists' : 'Scan to verify digital signature'}</p>
                </div>
                <div className="w-12 h-12 bg-slate-100 border border-slate-300 rounded flex items-center justify-center">
                  <QrCode className="w-10 h-10 text-slate-800" />
                </div>
              </div>
              <div className="mt-3 pt-4 border-t border-slate-200">
                <p className="font-bold text-slate-900">For {seller?.legalName}</p>
                <p className="text-[9px] text-slate-500 mt-2">Authorized Signatory / Plant Commercial Officer</p>
              </div>
            </div>
          </div>

          {/* Bottom Regulatory Declaration */}
          <p className="text-[9px] text-slate-500 text-center border-t border-slate-200 pt-1.5">
            {IS_STATIC_DEMO_MODE ? 'SAMPLE DEMO — NOT A TAX INVOICE. No tax filing, tax liability, or legal declaration is represented.' : invoiceData.declaration || 'Certified that the particulars given above are true and correct, and the goods comply with applicable regulations.'}
          </p>
        </div>

        {/* Dispatch Controls (if not dispatched yet) */}
        <div className="print:hidden bg-[#161b22] border border-[#30363d] rounded-lg p-3">
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-2">
              <Truck className="w-4 h-4 text-[#58a6ff]" />
              <span className="text-xs font-semibold text-[#f0f6fc]">Logistics Dispatch & Gate Pass</span>
            </div>
            <span className="text-xs font-mono text-[#8b949e]">Status: {totals.fulfillmentStatus || 'Pending Dispatch'}</span>
          </div>

          {IS_STATIC_DEMO_MODE ? (
            <p role="status" className="rounded border border-amber-300/40 bg-amber-400/10 p-2 text-xs text-amber-100">Dispatch and gate pass are unavailable in the static demo. No shipment was created.</p>
          ) : dispatchSuccess ? (
            <div className="flex items-center gap-2 text-xs text-[#3fb950] font-medium bg-[#3fb950]/10 p-2 rounded border border-[#3fb950]/30">
              <CheckCircle className="w-4 h-4" />
              <span>Order successfully dispatched on Vehicle {vehicleNumber}. Gate pass recorded in Audit Trail.</span>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1.5">
                <span className="text-xs text-[#8b949e]">Vehicle:</span>
                <input
                  type="text"
                  value={vehicleNumber}
                  onChange={(e) => setVehicleNumber(e.target.value)}
                  className="bg-[#0d1117] border border-[#30363d] rounded px-2 py-1 text-xs text-[#f0f6fc] w-32 font-mono"
                  placeholder="GJ-07-TY-4421"
                />
              </div>

              <div className="flex items-center gap-1.5">
                <span className="text-xs text-[#8b949e]">Driver:</span>
                <input
                  type="text"
                  value={driverName}
                  onChange={(e) => setDriverName(e.target.value)}
                  className="bg-[#0d1117] border border-[#30363d] rounded px-2 py-1 text-xs text-[#f0f6fc] w-32"
                  placeholder="Suresh Parmar"
                />
              </div>

              <button
                onClick={handleDispatch}
                disabled={isDispatching}
                className="px-3 py-1 bg-[#388bfd] hover:bg-[#4c97ff] text-white text-xs font-semibold rounded transition-colors ml-auto flex items-center gap-1 cursor-pointer disabled:opacity-50"
              >
                <Truck className="w-3.5 h-3.5" />
                <span>{isDispatching ? 'Dispatching...' : 'Dispatch Order & Generate Gate Pass'}</span>
              </button>
            </div>
          )}
          {dispatchError && <p role="alert" className="mt-2 text-xs text-rose-300">{dispatchError}</p>}
        </div>
      </div>
    </Modal>
  );
};
