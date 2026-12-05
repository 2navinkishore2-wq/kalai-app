import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardList,
  Plus,
  Truck,
  Undo2,
  Wallet,
  WalletCards
} from 'lucide-react';
import { useApp } from '../store/AppContext';
import type { PaymentMethod, ProductKey, SkFlexExpense, SkFlexFrameVariant } from '../lib/types';
import { PAYMENT_METHODS } from '../lib/constants';
import {
  SK_FLEX_FRAME_VARIANTS,
  SK_FLEX_RATE_PRODUCTS,
  computeSkFlexSqft,
  findSkFlexFramePrice,
  skFlexJobsForBills,
  skFlexSummary,
  supplierDimensions,
  supplierPaymentTotal
} from '../lib/skflex';
import type { ManualSkFlexInput } from '../services/skflex';
import {
  createManualSkFlexExpense,
  createSelectedSkFlexExpenses,
  recordSupplierPayment,
  reverseSkFlexExpense
} from '../services/skflex';
import { formatDate, formatINR, todayISO } from '../lib/format';
import { round2 } from '../lib/money';
import {
  Button,
  Card,
  EmptyState,
  Field,
  Input,
  Modal,
  Pill,
  SearchInput,
  SectionNote,
  Select,
  StatCard,
  useToast
} from '../components/ui';

const PAY_METHODS: Exclude<PaymentMethod, 'Credit'>[] = PAYMENT_METHODS.filter((m): m is Exclude<PaymentMethod, 'Credit'> => m !== 'Credit');

const MANUAL_PRODUCTS: { key: ProductKey; label: string }[] = [
  { key: 'FLEX', label: 'Flex' },
  { key: 'STAR', label: 'Star' },
  { key: 'SUNPACK', label: 'Sunpack' },
  { key: 'VINYL', label: 'Vinyl' },
  { key: 'FRAME', label: 'Photo Frame' }
];

interface ManualForm {
  product: ProductKey;
  width: string;
  height: string;
  unit: 'ft' | 'in' | 'cm';
  frameKey: string;
  frameVariant: SkFlexFrameVariant;
  qty: string;
  rate: string;
  description: string;
  date: string;
  reference: string;
  notes: string;
  paidNow: boolean;
  paymentMethod: PaymentMethod;
}

const emptyManual = (frameKey: string): ManualForm => ({
  product: 'FLEX',
  width: '',
  height: '',
  unit: 'ft',
  frameKey,
  frameVariant: 'Beeding',
  qty: '1',
  rate: '',
  description: '',
  date: todayISO(),
  reference: '',
  notes: '',
  paidNow: false,
  paymentMethod: 'Cash'
});

function statusPill(status: SkFlexExpense['status']) {
  if (status === 'paid') return <Pill tone="green">Paid</Pill>;
  if (status === 'partial') return <Pill tone="gold">Partially paid</Pill>;
  return <Pill tone="red">Unpaid</Pill>;
}

/**
 * Expenses → SK Flex.
 *
 * The supplier ledger, the pending-bill-job selector and manual production
 * entries all live here. Nothing in this panel is ever printed for a customer.
 */
export function SkFlexPanel() {
  const app = useApp();
  const toast = useToast();
  const today = todayISO();
  const summary = useMemo(() => skFlexSummary(app.skflexExpenses, today), [app.skflexExpenses, today]);
  const billById = useMemo(() => new Map(app.bills.map((b) => [b.id, b])), [app.bills]);

  const [view, setView] = useState<'ledger' | 'pending'>('ledger');
  const [ledgerQuery, setLedgerQuery] = useState('');
  const [ledgerFrom, setLedgerFrom] = useState('');
  const [ledgerTo, setLedgerTo] = useState('');
  const [ledgerStatus, setLedgerStatus] = useState<'' | SkFlexExpense['status']>('');

  const [pendingFrom, setPendingFrom] = useState('');
  const [pendingTo, setPendingTo] = useState('');
  const [pendingQuery, setPendingQuery] = useState('');
  const [hideLinked, setHideLinked] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [creating, setCreating] = useState(false);

  const [paying, setPaying] = useState<SkFlexExpense | null>(null);
  const [payForm, setPayForm] = useState({ amount: '', date: today, method: 'Cash' as PaymentMethod, reference: '' });
  const [payError, setPayError] = useState('');
  const [paySaving, setPaySaving] = useState(false);

  const [reversing, setReversing] = useState<SkFlexExpense | null>(null);
  const [reverseReason, setReverseReason] = useState('');
  const [reverseSaving, setReverseSaving] = useState(false);

  const [manualOpen, setManualOpen] = useState(false);
  const [manual, setManual] = useState<ManualForm>(() => emptyManual(app.skflexRates.frames[0]?.key || ''));
  const [manualError, setManualError] = useState('');
  const [manualSaving, setManualSaving] = useState(false);

  const ledger = useMemo(() => {
    const q = ledgerQuery.trim().toLowerCase();
    return [...app.skflexExpenses]
      .filter((e) => {
        if (ledgerFrom && e.workDate < ledgerFrom) return false;
        if (ledgerTo && e.workDate > ledgerTo) return false;
        if (ledgerStatus && e.status !== ledgerStatus) return false;
        if (!q) return true;
        const haystack = [e.label, e.billNumber, e.customerName, e.description, e.reference, e.notes, e.frameSizeLabel]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return haystack.includes(q);
      })
      .sort((a, b) => (a.workDate === b.workDate ? (a.createdAt < b.createdAt ? 1 : -1) : a.workDate < b.workDate ? 1 : -1));
  }, [app.skflexExpenses, ledgerQuery, ledgerFrom, ledgerTo, ledgerStatus]);

  const allJobs = useMemo(
    () => skFlexJobsForBills(app.bills, app.skflexExpenses, app.skflexRates),
    [app.bills, app.skflexExpenses, app.skflexRates]
  );
  const jobs = useMemo(() => {
    const q = pendingQuery.trim().toLowerCase();
    return allJobs.filter((job) => {
      if (pendingFrom && job.billDate < pendingFrom) return false;
      if (pendingTo && job.billDate > pendingTo) return false;
      if (hideLinked && job.linked) return false;
      if (!q) return true;
      return [job.billNumber, job.customerName, job.label, job.itemName, job.dimensions].filter(Boolean).join(' ').toLowerCase().includes(q);
    });
  }, [allJobs, pendingFrom, pendingTo, pendingQuery, hideLinked]);

  const selectable = jobs.filter((job) => !job.linked && job.quote.ok);
  const selectedJobs = allJobs.filter((job) => !job.linked && job.quote.ok && selected.has(job.expenseId));
  const selectedTotal = round2(selectedJobs.reduce((sum, job) => sum + (job.quote.ok ? job.quote.amount : 0), 0));

  const toggleJob = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAll = () => {
    const ids = selectable.map((job) => job.expenseId);
    setSelected((prev) => (ids.every((id) => prev.has(id)) ? new Set() : new Set(ids)));
  };

  const createSelected = async () => {
    if (selectedJobs.length === 0 || creating) return;
    setCreating(true);
    try {
      const result = await createSelectedSkFlexExpenses(app.service, app.bills, selectedJobs, app.skflexRates, app.user);
      if (result.created > 0) toast(`${result.created} SK Flex expense${result.created === 1 ? '' : 's'} recorded as unpaid`, 'success');
      if (result.skipped > 0) toast(`${result.skipped} job${result.skipped === 1 ? ' was' : 's were'} already linked — no duplicate created`, 'info');
      if (result.problems.length > 0) toast(result.problems.join('; '), 'warn');
      setSelected(new Set());
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setCreating(false);
    }
  };

  const openPayment = (expense: SkFlexExpense) => {
    const balance = round2(Math.max(0, expense.amount - supplierPaymentTotal(expense)));
    setPaying(expense);
    setPayForm({ amount: String(balance), date: today, method: 'Cash', reference: '' });
    setPayError('');
  };

  const savePayment = async () => {
    if (!paying || paySaving) return;
    setPayError('');
    const amount = parseFloat(payForm.amount);
    if (!Number.isFinite(amount) || amount <= 0) return setPayError('Enter a supplier payment greater than zero.');
    setPaySaving(true);
    try {
      await recordSupplierPayment(
        app.service,
        paying,
        { amount, date: payForm.date, method: payForm.method, reference: payForm.reference },
        app.user
      );
      toast('Supplier payment recorded', 'success');
      setPaying(null);
    } catch (e) {
      setPayError((e as Error).message);
    } finally {
      setPaySaving(false);
    }
  };

  const saveReverse = async () => {
    if (!reversing || reverseSaving) return;
    setReverseSaving(true);
    try {
      await reverseSkFlexExpense(app.service, reversing, reverseReason, app.user);
      toast('SK Flex expense reversed — the record and its history are kept', 'success');
      setReversing(null);
      setReverseReason('');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setReverseSaving(false);
    }
  };

  const frameRow = app.skflexRates.frames.find((f) => f.key === manual.frameKey) || app.skflexRates.frames[0];
  const manualQty = parseFloat(manual.qty) || 0;
  const manualPreview = useMemo(() => {
    if (manual.product === 'FRAME') {
      if (!frameRow) return { amount: 0, detail: 'Choose a frame size.' };
      const override = parseFloat(manual.rate);
      const price = Number.isFinite(override) ? override : findSkFlexFramePrice(app.skflexRates, frameRow.width, frameRow.height, manual.frameVariant);
      return {
        amount: price == null ? 0 : round2(price * manualQty),
        detail: price == null
          ? `No SK Flex price for ${frameRow.label} · ${manual.frameVariant}. Enter the actual price.`
          : `${formatINR(price)}/piece × ${manualQty}`
      };
    }
    const width = parseFloat(manual.width);
    const height = parseFloat(manual.height);
    const override = parseFloat(manual.rate);
    const rate = Number.isFinite(override) ? override : app.skflexRates.rates[manual.product as (typeof SK_FLEX_RATE_PRODUCTS)[number]] || 0;
    const factor = manual.unit === 'ft' ? 12 : manual.unit === 'cm' ? 1 / 2.54 : 1;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return { amount: 0, detail: 'Enter width and height to see the amount.' };
    }
    const quote = computeSkFlexSqft(width * factor, height * factor, manualQty, rate);
    return {
      amount: quote.amount,
      detail: `${quote.areaSqft} sq.ft × ${formatINR(quote.rate)} × ${manualQty}`
    };
  }, [manual, frameRow, manualQty, app.skflexRates]);

  const saveManual = async () => {
    if (manualSaving) return;
    setManualError('');
    const quantity = parseFloat(manual.qty);
    const override = manual.rate.trim() === '' ? undefined : parseFloat(manual.rate);
    if (override !== undefined && (!Number.isFinite(override) || override < 0)) {
      return setManualError('Enter a valid rate, or leave it blank to use the saved SK Flex rate.');
    }
    const input: ManualSkFlexInput = {
      product: manual.product,
      quantity,
      rate: override,
      date: manual.date,
      reference: manual.reference,
      notes: manual.notes,
      description: manual.description,
      paidNow: manual.paidNow,
      paymentMethod: manual.paymentMethod
    };
    if (manual.product === 'FRAME') {
      if (!frameRow) return setManualError('No frame sizes are configured. Add one in Products & Rates.');
      input.frameWidth = frameRow.width;
      input.frameHeight = frameRow.height;
      input.frameVariant = manual.frameVariant;
    } else {
      input.width = parseFloat(manual.width);
      input.height = parseFloat(manual.height);
      input.unit = manual.unit;
    }
    setManualSaving(true);
    try {
      await createManualSkFlexExpense(app.service, input, app.skflexRates, app.user);
      toast('Manual SK Flex expense saved', 'success');
      setManualOpen(false);
      setManual(emptyManual(app.skflexRates.frames[0]?.key || ''));
    } catch (e) {
      setManualError((e as Error).message);
    } finally {
      setManualSaving(false);
    }
  };

  const changeManualProduct = (product: ProductKey) => {
    setManual((m) => ({ ...m, product, rate: '' }));
    setManualError('');
  };

  return (
    <div>
      <div className="grid grid-4" style={{ marginBottom: 14 }}>
        <StatCard label="Total SK Flex expenses" value={formatINR(summary.totalExpenses)} icon={<Truck size={16} />} tone="red" hint={`${summary.count} job${summary.count === 1 ? '' : 's'} recorded`} />
        <StatCard label="Supplier payments" value={formatINR(summary.totalPaid)} icon={<WalletCards size={16} />} tone="green" hint="Actual money paid to SK Flex" />
        <StatCard label="Outstanding payable" value={formatINR(summary.outstanding)} icon={<AlertTriangle size={16} />} tone={summary.outstanding > 0 ? 'gold' : 'green'} hint={`${summary.unpaidCount} unpaid · ${summary.partialCount} partial`} />
        <StatCard label="This month" value={formatINR(summary.monthExpenses)} icon={<ClipboardList size={16} />} tone="brand" hint={`Today ${formatINR(summary.todayExpenses)}`} />
      </div>

      <Card>
        <div className="row" style={{ justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
          <div className="chip-row" style={{ marginBottom: 0 }}>
            <button className={`chip${view === 'ledger' ? ' active' : ''}`} onClick={() => setView('ledger')}>
              <Wallet size={14} style={{ verticalAlign: -2 }} /> Supplier ledger
            </button>
            <button className={`chip${view === 'pending' ? ' active' : ''}`} onClick={() => setView('pending')}>
              <ClipboardList size={14} style={{ verticalAlign: -2 }} /> Pending bill jobs
            </button>
          </div>
          <Button onClick={() => { setManual(emptyManual(app.skflexRates.frames[0]?.key || '')); setManualError(''); setManualOpen(true); }}>
            <Plus size={16} /> Manual expense
          </Button>
        </div>
        <SectionNote tone="info">
          Creating an unpaid SK Flex expense does not reduce cash. Only an actual supplier payment does. Customer receipts, customer
          outstanding and supplier payable are tracked separately.
        </SectionNote>
      </Card>

      {view === 'ledger' ? (
        <Card title="SK Flex account" subtitle="Every production job, its cost, payments and remaining balance." padded={false}>
          <div style={{ padding: 12 }}>
            <div className="row" style={{ gap: 9, flexWrap: 'wrap' }}>
              <div style={{ flex: 1, minWidth: 210 }}><SearchInput value={ledgerQuery} onChange={setLedgerQuery} placeholder="Search bill, customer, job or note…" /></div>
              <Input type="date" style={{ width: 150 }} value={ledgerFrom} onChange={(e) => setLedgerFrom(e.target.value)} aria-label="From date" />
              <Input type="date" style={{ width: 150 }} value={ledgerTo} onChange={(e) => setLedgerTo(e.target.value)} aria-label="To date" />
              <Select style={{ width: 160 }} value={ledgerStatus} onChange={(e) => setLedgerStatus(e.target.value as '' | SkFlexExpense['status'])}>
                <option value="">All statuses</option>
                <option value="unpaid">Unpaid</option>
                <option value="partial">Partially paid</option>
                <option value="paid">Paid</option>
              </Select>
            </div>
          </div>
          {ledger.length === 0 ? (
            <EmptyState
              icon={<Truck size={22} />}
              title={app.skflexExpenses.length === 0 ? 'No SK Flex expenses yet' : 'No SK Flex expenses match'}
              text={app.skflexExpenses.length === 0 ? 'Tick “Add to SK Flex Expense?” on a bill, select pending jobs, or add a manual expense.' : 'Try clearing the filters.'}
            />
          ) : (
            <div className="table-wrap" style={{ border: 0, borderRadius: 0 }}>
              <table className="tbl stack-cards">
                <thead>
                  <tr><th>Date</th><th>Job</th><th className="num">Qty × rate</th><th className="num">Expense</th><th className="num">Paid</th><th className="num">Balance</th><th>Status</th><th className="actions"></th></tr>
                </thead>
                <tbody>
                  {ledger.map((expense) => {
                    const bill = expense.billId ? billById.get(expense.billId) : undefined;
                    const billCancelled = bill?.status === 'cancelled' || bill?.cancelled === true;
                    return (
                      <tr key={expense.id} style={{ opacity: expense.reversed ? 0.55 : 1 }}>
                        <td data-label="Date">{formatDate(expense.workDate)}</td>
                        <td data-label="Job">
                          <div className="cell-main">
                            {expense.label}
                            {expense.itemName ? <span className="muted"> · {expense.itemName}</span> : null}
                          </div>
                          <div className="cell-sub">
                            {supplierDimensions(expense)}
                            {expense.billNumber ? ` · ${expense.billNumber}` : expense.source === 'manual' ? ' · Manual entry' : ''}
                            {expense.customerName ? ` · ${expense.customerName}` : ''}
                          </div>
                          {expense.description ? <div className="cell-sub">{expense.description}</div> : null}
                          {expense.reversed ? (
                            <div className="cell-sub" style={{ color: 'var(--red)' }}>Reversed: {expense.reverseReason || 'owner correction'}</div>
                          ) : null}
                          {billCancelled && !expense.reversed ? (
                            <div className="cell-sub" style={{ color: 'var(--red)' }}>Bill cancelled — reverse this expense if the job was not produced.</div>
                          ) : null}
                        </td>
                        <td className="num" data-label="Qty × rate">{expense.quantity} × {formatINR(expense.rate)}{expense.rateUnit === 'piece' ? '/pc' : '/sq.ft'}</td>
                        <td className="num" data-label="Expense"><b>{formatINR(expense.amount)}</b></td>
                        <td className="num" data-label="Paid">{formatINR(supplierPaymentTotal(expense))}</td>
                        <td className="num" data-label="Balance"><b>{formatINR(Math.max(0, expense.amount - supplierPaymentTotal(expense)))}</b></td>
                        <td data-label="Status">
                          {expense.reversed ? <Pill tone="neutral">Reversed</Pill> : statusPill(expense.status)}
                          {expense.payments?.length ? <div className="cell-sub">{expense.payments.length} payment{expense.payments.length === 1 ? '' : 's'}</div> : null}
                        </td>
                        <td className="actions">
                          {!expense.reversed ? (
                            <>
                              <button className="icon-btn" title="Record supplier payment" onClick={() => openPayment(expense)} disabled={expense.status === 'paid'}>
                                <Wallet size={14} />
                              </button>
                              <button className="icon-btn danger" title="Reverse this expense" style={{ marginLeft: 6 }} onClick={() => { setReversing(expense); setReverseReason(''); }}>
                                <Undo2 size={14} />
                              </button>
                            </>
                          ) : <span className="muted small">Kept for audit</span>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          <div style={{ padding: 12 }}>
            <SectionNote tone="warn">
              Total supplier payable: <b>{formatINR(summary.outstanding)}</b>. Supplier payment status is independent of the customer's
              invoice status. Reversing an expense never deletes its payment history.
            </SectionNote>
          </div>
        </Card>
      ) : (
        <Card title="Pending bill jobs" subtitle="Choose exactly the jobs that were actually produced by SK Flex." padded={false}>
          <div style={{ padding: 12 }}>
            <div className="row" style={{ gap: 9, flexWrap: 'wrap', marginBottom: 9 }}>
              <div style={{ flex: 1, minWidth: 210 }}><SearchInput value={pendingQuery} onChange={setPendingQuery} placeholder="Search bill, customer or item…" /></div>
              <Input type="date" style={{ width: 150 }} value={pendingFrom} onChange={(e) => setPendingFrom(e.target.value)} aria-label="From bill date" />
              <Input type="date" style={{ width: 150 }} value={pendingTo} onChange={(e) => setPendingTo(e.target.value)} aria-label="To bill date" />
              <label className="check" style={{ margin: 0 }}>
                <input type="checkbox" checked={hideLinked} onChange={(e) => setHideLinked(e.target.checked)} />
                Hide already linked
              </label>
            </div>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <Button variant="secondary" size="sm" onClick={toggleAll} disabled={selectable.length === 0}>
                {selectable.length > 0 && selectable.every((job) => selected.has(job.expenseId)) ? 'Clear selection' : 'Select all priced jobs'}
              </Button>
              <Button size="sm" onClick={() => void createSelected()} loading={creating} disabled={selectedJobs.length === 0}>
                <Plus size={14} /> Add {selectedJobs.length > 0 ? `${selectedJobs.length} ` : ''}expense{selectedJobs.length === 1 ? '' : 's'}
              </Button>
              <span className="muted small">
                {selectedJobs.length} selected · {formatINR(selectedTotal)} supplier cost · {allJobs.filter((j) => !j.linked).length} unlinked job{allJobs.filter((j) => !j.linked).length === 1 ? '' : 's'}
              </span>
            </div>
          </div>

          {jobs.length === 0 ? (
            <EmptyState
              icon={<CheckCircle2 size={22} />}
              title={hideLinked && allJobs.length > 0 ? 'Every job in this filter is already linked' : 'No eligible bill jobs'}
              text={allJobs.length === 0 ? 'Create a bill with a Flex, Star, Sunpack, Vinyl or Frame item first.' : 'Clear the date filter or untick “Hide already linked”.'}
            />
          ) : (
            <div className="table-wrap" style={{ border: 0, borderRadius: 0 }}>
              <table className="tbl stack-cards">
                <thead>
                  <tr><th></th><th>Bill</th><th>Customer</th><th>Product / item</th><th>Size</th><th className="num">Qty</th><th className="num">SK Flex cost</th><th>Link status</th></tr>
                </thead>
                <tbody>
                  {jobs.map((job) => {
                    const disabled = job.linked || !job.quote.ok;
                    return (
                      <tr key={job.expenseId} style={{ opacity: job.linked ? 0.65 : 1 }}>
                        <td data-label="Select">
                          <input
                            type="checkbox"
                            aria-label={`Select ${job.billNumber} ${job.label}`}
                            checked={selected.has(job.expenseId)}
                            disabled={disabled}
                            onChange={() => toggleJob(job.expenseId)}
                          />
                        </td>
                        <td data-label="Bill"><div className="cell-main">{job.billNumber}</div><div className="cell-sub">{formatDate(job.billDate)}</div></td>
                        <td data-label="Customer">{job.customerName}</td>
                        <td data-label="Product / item">
                          <div className="cell-main">{job.label}</div>
                          {job.itemName ? <div className="cell-sub">For: {job.itemName}</div> : null}
                        </td>
                        <td data-label="Size">{job.dimensions}</td>
                        <td className="num" data-label="Qty">{job.quantity}</td>
                        <td className="num" data-label="SK Flex cost">
                          {job.quote.ok ? <b>{formatINR(job.quote.amount)}</b> : <span className="small" style={{ color: 'var(--red)' }}>Not priced</span>}
                          {!job.quote.ok ? <div className="cell-sub">{job.quote.reason}</div> : null}
                        </td>
                        <td data-label="Link status">
                          {job.linked ? <Pill tone="green">Linked — no duplicate</Pill> : <Pill tone="neutral">Not linked</Pill>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          <div style={{ padding: 12 }}>
            <SectionNote tone="info">
              Only selected jobs create a supplier expense, and they start as <b>Unpaid</b>. A job that is already linked can never create a
              second expense, even after a reconnect or on another device. For a bill with ten items you can select just the three that SK Flex printed.
            </SectionNote>
          </div>
        </Card>
      )}

      <Modal
        open={!!paying}
        title="Record supplier payment"
        subtitle={paying ? `${paying.label}${paying.billNumber ? ` · ${paying.billNumber}` : ''} — outstanding ${formatINR(Math.max(0, paying.amount - supplierPaymentTotal(paying)))}` : ''}
        onClose={() => { if (!paySaving) setPaying(null); }}
        footer={
          <>
            <Button variant="ghost" onClick={() => setPaying(null)} disabled={paySaving}>Cancel</Button>
            <Button onClick={() => void savePayment()} loading={paySaving}>Record payment</Button>
          </>
        }
      >
        {paying ? (
          <>
            <div className="kv"><span>Expense</span><b>{formatINR(paying.amount)}</b></div>
            <div className="kv"><span>Already paid</span><b>{formatINR(supplierPaymentTotal(paying))}</b></div>
            <div className="kv"><span>Balance</span><b>{formatINR(Math.max(0, paying.amount - supplierPaymentTotal(paying)))}</b></div>
            <div className="input-row" style={{ marginTop: 10 }}>
              <Field label="Amount (₹)" required><Input type="number" min={0} step="any" value={payForm.amount} onChange={(e) => setPayForm({ ...payForm, amount: e.target.value })} /></Field>
              <Field label="Payment date"><Input type="date" value={payForm.date} onChange={(e) => setPayForm({ ...payForm, date: e.target.value })} /></Field>
            </div>
            <div className="input-row" style={{ marginTop: 10 }}>
              <Field label="Method">
                <Select value={payForm.method} onChange={(e) => setPayForm({ ...payForm, method: e.target.value as PaymentMethod })}>
                  {PAY_METHODS.map((m) => <option key={m} value={m}>{m}</option>)}
                </Select>
              </Field>
              <Field label="Reference" hint="Optional"><Input value={payForm.reference} onChange={(e) => setPayForm({ ...payForm, reference: e.target.value })} placeholder="UPI / cheque no." /></Field>
            </div>
            {payError ? <div className="form-error" style={{ marginTop: 8 }}>{payError}</div> : null}
            <SectionNote tone="info">This payment is the only action that reduces the cash balance for this expense. Overpayment is refused.</SectionNote>
          </>
        ) : null}
      </Modal>

      <Modal
        open={!!reversing}
        title="Reverse this SK Flex expense?"
        subtitle={reversing ? `${reversing.label} — ${formatINR(reversing.amount)}` : ''}
        onClose={() => { if (!reverseSaving) setReversing(null); }}
        footer={
          <>
            <Button variant="ghost" onClick={() => setReversing(null)} disabled={reverseSaving}>Keep expense</Button>
            <Button variant="danger" onClick={() => void saveReverse()} loading={reverseSaving}>Reverse expense</Button>
          </>
        }
      >
        {reversing ? (
          <>
            <Field label="Reason" hint="Recorded in the audit trail.">
              <Input value={reverseReason} onChange={(e) => setReverseReason(e.target.value)} placeholder="e.g. job cancelled by customer" maxLength={160} />
            </Field>
            <SectionNote tone="warn">
              The record is kept, excluded from the supplier total and marked reversed. {supplierPaymentTotal(reversing) > 0
                ? `${formatINR(supplierPaymentTotal(reversing))} in supplier payments is already recorded and stays in the cash history — the money did leave the business.`
                : 'No supplier payment has been recorded, so cash is not affected.'}
            </SectionNote>
          </>
        ) : null}
      </Modal>

      <Modal
        open={manualOpen}
        title="Manual SK Flex expense"
        subtitle="For printing that SK Flex produced without a KALAI DIGITAL customer bill."
        onClose={() => { if (!manualSaving) setManualOpen(false); }}
        width={680}
        footer={
          <>
            <Button variant="ghost" onClick={() => setManualOpen(false)} disabled={manualSaving}>Cancel</Button>
            <Button onClick={() => void saveManual()} loading={manualSaving}><Plus size={15} /> Save expense</Button>
          </>
        }
      >
        <div className="input-row">
          <Field label="Product" required>
            <Select value={manual.product} onChange={(e) => changeManualProduct(e.target.value as ProductKey)}>
              {MANUAL_PRODUCTS.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
            </Select>
          </Field>
          <Field label="Quantity" required><Input type="number" min={1} step="any" value={manual.qty} onChange={(e) => setManual((m) => ({ ...m, qty: e.target.value }))} /></Field>
          <Field label="Work date" required><Input type="date" value={manual.date} onChange={(e) => setManual((m) => ({ ...m, date: e.target.value }))} /></Field>
        </div>

        {manual.product === 'FRAME' ? (
          <div className="input-row" style={{ marginTop: 10 }}>
            <Field label="Frame size" required>
              <Select value={manual.frameKey} onChange={(e) => setManual((m) => ({ ...m, frameKey: e.target.value }))}>
                {app.skflexRates.frames.map((row) => <option key={row.key} value={row.key}>{row.label}</option>)}
              </Select>
            </Field>
            <Field label="Variant" required>
              <Select value={manual.frameVariant} onChange={(e) => setManual((m) => ({ ...m, frameVariant: e.target.value as SkFlexFrameVariant }))}>
                {SK_FLEX_FRAME_VARIANTS.map((variant) => <option key={variant} value={variant}>{variant}</option>)}
              </Select>
            </Field>
            <Field label="Rate override (₹/piece)" hint="Blank uses the price list"><Input type="number" min={0} step="any" value={manual.rate} onChange={(e) => setManual((m) => ({ ...m, rate: e.target.value }))} placeholder="—" /></Field>
          </div>
        ) : (
          <div className="input-row" style={{ marginTop: 10 }}>
            <Field label={`Width (${manual.unit})`} required><Input type="number" min={0} step="any" value={manual.width} onChange={(e) => setManual((m) => ({ ...m, width: e.target.value }))} /></Field>
            <Field label={`Height (${manual.unit})`} required><Input type="number" min={0} step="any" value={manual.height} onChange={(e) => setManual((m) => ({ ...m, height: e.target.value }))} /></Field>
            <Field label="Unit">
              <Select value={manual.unit} onChange={(e) => setManual((m) => ({ ...m, unit: e.target.value as 'ft' | 'in' | 'cm' }))}>
                <option value="ft">Feet</option>
                <option value="in">Inches</option>
                <option value="cm">Centimetres</option>
              </Select>
            </Field>
            <Field label="Rate override (₹)" hint="Blank uses the SK Flex rate">
              <Input type="number" min={0} step="any" value={manual.rate} onChange={(e) => setManual((m) => ({ ...m, rate: e.target.value }))} placeholder={String(app.skflexRates.rates[manual.product as (typeof SK_FLEX_RATE_PRODUCTS)[number]] ?? '')} />
            </Field>
          </div>
        )}

        <div className="calc-preview" style={{ marginTop: 10 }}>
          Expense amount: <b>{formatINR(manualPreview.amount)}</b> · <span className="muted small">{manualPreview.detail}</span>
        </div>

        <div className="input-row" style={{ marginTop: 10 }}>
          <Field label="Work description" hint="Optional"><Input value={manual.description} onChange={(e) => setManual((m) => ({ ...m, description: e.target.value }))} maxLength={120} placeholder="e.g. Shop board print" /></Field>
          <Field label="Reference number" hint="Optional"><Input value={manual.reference} onChange={(e) => setManual((m) => ({ ...m, reference: e.target.value }))} maxLength={60} /></Field>
        </div>
        <div style={{ marginTop: 10 }}>
          <Field label="Notes" hint="Optional"><textarea className="textarea" value={manual.notes} onChange={(e) => setManual((m) => ({ ...m, notes: e.target.value }))} maxLength={300} /></Field>
        </div>
        <div className="input-row" style={{ marginTop: 10 }}>
          <Field label="Already paid to SK Flex?">
            <label className="check" style={{ minHeight: 38 }}>
              <input type="checkbox" checked={manual.paidNow} onChange={(e) => setManual((m) => ({ ...m, paidNow: e.target.checked }))} />
              Record a supplier payment now
            </label>
          </Field>
          {manual.paidNow ? (
            <Field label="Paid by">
              <Select value={manual.paymentMethod} onChange={(e) => setManual((m) => ({ ...m, paymentMethod: e.target.value as PaymentMethod }))}>
                {PAY_METHODS.map((m) => <option key={m} value={m}>{m}</option>)}
              </Select>
            </Field>
          ) : <Field label="Default status"><div className="calc-preview" style={{ minHeight: 38, display: 'flex', alignItems: 'center' }}>Unpaid — payable to SK Flex</div></Field>}
        </div>
        {manualError ? <div className="form-error" style={{ marginTop: 8 }}>{manualError}</div> : null}
        <SectionNote tone="info">
          Manual entries never create a customer invoice or customer revenue. They record only the SK Flex production cost and its payable.
        </SectionNote>
      </Modal>
    </div>
  );
}
