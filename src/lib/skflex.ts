/**
 * KALAI DIGITAL — SK Flex supplier expenses.
 *
 * SK Flex (previously SK Media) is the external printing provider. Its charges
 * are production COSTS for KALAI DIGITAL and are completely independent of the
 * customer selling rates stored in `productConfigs` and `frameSizes`.
 *
 * Everything here is pure: normalisation of the owner-editable rate book,
 * square-foot/frame quotes, duplicate-safe expense IDs, pending-job discovery
 * and cash-aware supplier totals. Persistence lives in `services/skflex.ts`.
 *
 * Rules encoded here (never change without the owner's instruction):
 *  - Opening rates come from the owner's supplied list, never from selling
 *    rates: Flex ₹7.50, Star ₹25, Sunpack ₹25, Vinyl ₹25 per sq.ft.
 *  - A missing frame variant price (`—`) is "not supplied", NOT ₹0 and is
 *    never fabricated.
 *  - Beeding is its own price variant. It is never folded into 1 Inch.
 *  - Creating an expense does not move cash; only supplier payments do.
 */

import type {
  Bill,
  BillItem,
  Expense,
  Payment,
  PaymentMethod,
  ProductKey,
  SkFlexExpense,
  SkFlexFramePrice,
  SkFlexFrameVariant,
  SkFlexPayment,
  SkFlexRatesConfig,
  SkFlexStatus
} from './types';
import { round2, sum } from './money';

export const SK_FLEX_PROVIDER = 'SK_FLEX';
export const SK_FLEX_PROVIDER_NAME = 'SK Flex';
export const SK_FLEX_RATES_DOC_ID = 'rates';

export const SK_FLEX_RATE_PRODUCTS = ['FLEX', 'STAR', 'SUNPACK', 'VINYL'] as const;
export type SkFlexRateProduct = (typeof SK_FLEX_RATE_PRODUCTS)[number];

/** The owner's supplied SK Flex expense rates. Not selling rates. */
export const SK_FLEX_OPENING_RATES: Record<SkFlexRateProduct, number> = {
  FLEX: 7.5,
  STAR: 25,
  SUNPACK: 25,
  VINYL: 25
};

export const SK_FLEX_FRAME_VARIANTS: SkFlexFrameVariant[] = ['Beeding', '1 Inch', '1.5 Inch', '2 Inch'];

type FrameSeed = { width: number; height: number; prices: Partial<Record<SkFlexFrameVariant, number>> };

/**
 * The complete SK PHOTO FRAME price list exactly as supplied. Omitted variants
 * were printed as `—` on the owner's chart.
 */
const FRAME_SEED: FrameSeed[] = [
  { width: 8, height: 6, prices: { Beeding: 70, '1 Inch': 130 } },
  { width: 10, height: 8, prices: { Beeding: 110, '1 Inch': 175 } },
  { width: 12, height: 8, prices: { Beeding: 125, '1 Inch': 200, '1.5 Inch': 240 } },
  { width: 12, height: 10, prices: { Beeding: 170, '1 Inch': 250, '1.5 Inch': 290 } },
  { width: 10, height: 15, prices: { Beeding: 190, '1 Inch': 260, '1.5 Inch': 300 } },
  { width: 12, height: 15, prices: { Beeding: 225, '1 Inch': 275, '1.5 Inch': 330 } },
  { width: 12, height: 18, prices: { Beeding: 255, '1 Inch': 350, '1.5 Inch': 400, '2 Inch': 450 } },
  { width: 12, height: 24, prices: { Beeding: 420, '1 Inch': 560, '1.5 Inch': 610, '2 Inch': 660 } },
  { width: 12, height: 30, prices: { Beeding: 500, '1 Inch': 675, '1.5 Inch': 775, '2 Inch': 825 } },
  { width: 12, height: 36, prices: { Beeding: 620, '1 Inch': 740, '1.5 Inch': 835, '2 Inch': 940 } },
  { width: 16, height: 20, prices: { Beeding: 565, '1 Inch': 670, '1.5 Inch': 770, '2 Inch': 910 } },
  { width: 16, height: 24, prices: { Beeding: 675, '1 Inch': 775, '1.5 Inch': 880, '2 Inch': 1020 } },
  { width: 18, height: 24, prices: { Beeding: 760, '1 Inch': 870, '1.5 Inch': 970, '2 Inch': 1120 } },
  { width: 20, height: 24, prices: { Beeding: 850, '1 Inch': 950, '1.5 Inch': 1050, '2 Inch': 1200 } },
  { width: 20, height: 30, prices: { Beeding: 1050, '1 Inch': 1160, '1.5 Inch': 1310, '2 Inch': 1600 } },
  { width: 24, height: 36, prices: { Beeding: 1515, '1 Inch': 1720, '1.5 Inch': 2110, '2 Inch': 2500 } },
  { width: 30, height: 40, prices: { Beeding: 2150, '1 Inch': 2680, '1.5 Inch': 2850, '2 Inch': 3350 } },
  { width: 36, height: 40, prices: { Beeding: 2550, '1 Inch': 3200, '1.5 Inch': 3500, '2 Inch': 3950 } },
  { width: 36, height: 48, prices: { Beeding: 3050, '1 Inch': 3850, '1.5 Inch': 4300, '2 Inch': 4800 } }
];

/** Stable key shared by the frame table, bills and SK Flex price rows. */
export function skFlexFrameKey(width: number, height: number): string {
  const a = Number.isFinite(width) ? width : 0;
  const b = Number.isFinite(height) ? height : 0;
  return `${Math.min(a, b)}x${Math.max(a, b)}`;
}

function frameLabel(width: number, height: number): string {
  return `${width}×${height}`;
}

export const SK_FLEX_FRAME_SEED: SkFlexFramePrice[] = FRAME_SEED.map((row) => ({
  key: skFlexFrameKey(row.width, row.height),
  label: frameLabel(row.width, row.height),
  width: row.width,
  height: row.height,
  prices: { ...row.prices }
}));

export function openingSkFlexRates(): SkFlexRatesConfig {
  return {
    id: SK_FLEX_RATES_DOC_ID,
    rates: { ...SK_FLEX_OPENING_RATES },
    frames: SK_FLEX_FRAME_SEED.map((row) => ({ ...row, prices: { ...row.prices } }))
  };
}

function finite(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export type RawSkFlexRates = {
  id?: string;
  rates?: Partial<Record<SkFlexRateProduct, unknown>>;
  frames?: SkFlexFramePrice[];
  updatedAt?: string;
};

/**
 * Merges the saved rate book with the supplied opening list.
 * - A saved rate always wins; a missing rate falls back to the owner's list.
 * - Saved frame prices win; `undefined` stays unsupplied.
 * - Owner-added sizes are kept.
 * - Idempotent and safe on every device.
 */
export function normalizeSkFlexRates(raw?: RawSkFlexRates | null): SkFlexRatesConfig {
  const rates = { ...SK_FLEX_OPENING_RATES };
  for (const key of SK_FLEX_RATE_PRODUCTS) {
    const saved = finite(raw?.rates?.[key]);
    if (saved != null && saved >= 0) rates[key] = round2(saved);
  }

  const savedRows = Array.isArray(raw?.frames) ? raw!.frames : [];
  const seeded = new Map(SK_FLEX_FRAME_SEED.map((row) => [row.key, row]));
  const merged = new Map<string, SkFlexFramePrice>();

  for (const seed of SK_FLEX_FRAME_SEED) {
    merged.set(seed.key, { ...seed, prices: { ...seed.prices } });
  }

  for (const row of savedRows) {
    if (!row || typeof row !== 'object') continue;
    const width = finite(row.width);
    const height = finite(row.height);
    const key = text(row.key) || (width != null && height != null ? skFlexFrameKey(width, height) : '');
    if (!key) continue;
    const seed = seeded.get(key);
    const next: SkFlexFramePrice = merged.get(key) || {
      key,
      label: text(row.label) || (width != null && height != null ? frameLabel(width, height) : key),
      width: width ?? seed?.width ?? 0,
      height: height ?? seed?.height ?? 0,
      prices: {}
    };
    for (const variant of SK_FLEX_FRAME_VARIANTS) {
      const value = finite(row.prices?.[variant]);
      if (value != null && value >= 0) next.prices[variant] = round2(value);
    }
    merged.set(key, next);
  }

  const ordered = [...merged.values()].sort((a, b) => {
    const indexA = SK_FLEX_FRAME_SEED.findIndex((s) => s.key === a.key);
    const indexB = SK_FLEX_FRAME_SEED.findIndex((s) => s.key === b.key);
    if (indexA !== -1 && indexB !== -1) return indexA - indexB;
    if (indexA !== -1) return -1;
    if (indexB !== -1) return 1;
    return a.width * a.height - b.width * b.height || a.width - b.width;
  });

  return { id: SK_FLEX_RATES_DOC_ID, rates, frames: ordered, updatedAt: text(raw?.updatedAt) || undefined };
}

/** The document shape written back after an owner edit. */
export function skFlexRatesDocument(config: SkFlexRatesConfig): Record<string, unknown> {
  return {
    provider: SK_FLEX_PROVIDER,
    rates: { ...config.rates },
    frames: config.frames.map((row) => ({
      key: row.key,
      label: row.label,
      width: row.width,
      height: row.height,
      prices: { ...row.prices }
    }))
  };
}

/** Rate per sq.ft for a bill product, or 0 when SK Flex does not price it. */
export function skFlexProductRate(config: SkFlexRatesConfig, product: ProductKey): number {
  return (SK_FLEX_RATE_PRODUCTS as readonly string[]).includes(product)
    ? config.rates[product as SkFlexRateProduct] ?? 0
    : 0;
}

/** Finds the supplied frame price, or null when that variant was not priced. */
export function findSkFlexFramePrice(
  config: SkFlexRatesConfig,
  width: number,
  height: number,
  variant: SkFlexFrameVariant
): number | null {
  const key = skFlexFrameKey(width, height);
  const row = config.frames.find((r) => r.key === key);
  if (!row) return null;
  const price = row.prices[variant];
  return typeof price === 'number' && Number.isFinite(price) && price >= 0 ? price : null;
}

/** Maps the bill's beading choice onto the supplied price-list variant. */
export function beadingToFrameVariant(beading?: string | null): SkFlexFrameVariant {
  const raw = (beading || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!raw) return '1 Inch';
  if (raw.startsWith('beed') || raw.startsWith('பீட')) return 'Beeding';
  if (raw.startsWith('2')) return '2 Inch';
  if (/^1(\.5|½|1\/2)|^1 ?1\/2/.test(raw)) return '1.5 Inch';
  if (raw.startsWith('1')) return '1 Inch';
  return '1 Inch';
}

export function parseFrameSizeLabel(label?: string | null): { width: number; height: number } | null {
  const match = /(\d+(?:\.\d+)?)\s*[×xX*]\s*(\d+(?:\.\d+)?)/.exec(label || '');
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? { width, height } : null;
}

export interface SkFlexSqftQuote {
  areaSqft: number;
  rate: number;
  quantity: number;
  amount: number;
}

/**
 *   Area   = (widthIn × heightIn) ÷ 144
 *   Amount = Area × SK Flex rate per sq.ft × quantity
 * Dimensions in feet/cm are converted to inches by the caller.
 */
export function computeSkFlexSqft(widthIn: number, heightIn: number, quantity: number, rate: number): SkFlexSqftQuote {
  const qty = Number.isFinite(quantity) && quantity > 0 ? quantity : 0;
  const safeRate = Number.isFinite(rate) && rate > 0 ? rate : 0;
  if (!Number.isFinite(widthIn) || !Number.isFinite(heightIn) || widthIn <= 0 || heightIn <= 0 || qty <= 0) {
    return { areaSqft: 0, rate: safeRate, quantity: qty, amount: 0 };
  }
  const areaSqft = round2((widthIn * heightIn) / 144);
  return { areaSqft, rate: safeRate, quantity: qty, amount: round2(areaSqft * safeRate * qty) };
}

export type SkFlexQuote =
  | {
      ok: true;
      label: string;
      product: ProductKey;
      quantity: number;
      rate: number;
      rateUnit: 'sqft' | 'piece';
      amount: number;
      areaSqft?: number;
      widthIn?: number;
      heightIn?: number;
      frameSizeLabel?: string;
      frameVariant?: SkFlexFrameVariant;
    }
  | { ok: false; reason: string };

/** Quotes the SK Flex cost of one saved bill line (never the selling price). */
export function quoteBillItem(item: BillItem, config: SkFlexRatesConfig): SkFlexQuote {
  if (item.product === 'CUSTOM') return { ok: false, reason: 'Custom lines have no SK Flex production rate.' };
  if (!Number.isFinite(item.qty) || item.qty <= 0) return { ok: false, reason: 'Quantity must be greater than zero.' };

  if (item.product === 'FRAME') {
    const size = parseFrameSizeLabel(item.frameSizeLabel);
    if (!size) return { ok: false, reason: 'This frame line has no recognisable size.' };
    const variant = item.skflexVariant || beadingToFrameVariant(item.beading);
    const price = findSkFlexFramePrice(config, size.width, size.height, variant);
    if (price == null) return { ok: false, reason: `No SK Flex price for ${size.width}×${size.height} · ${variant}.` };
    return {
      ok: true,
      label: item.label || 'Frame',
      product: item.product,
      quantity: item.qty,
      rate: price,
      rateUnit: 'piece',
      amount: round2(price * item.qty),
      frameSizeLabel: item.frameSizeLabel,
      frameVariant: variant
    };
  }

  const rate = skFlexProductRate(config, item.product);
  if (!(rate > 0)) return { ok: false, reason: `No SK Flex rate is set for ${item.label}.` };
  if (!Number.isFinite(item.widthIn) || !Number.isFinite(item.heightIn) || (item.widthIn || 0) <= 0 || (item.heightIn || 0) <= 0) {
    return { ok: false, reason: 'This line has no valid dimensions.' };
  }
  const quote = computeSkFlexSqft(item.widthIn!, item.heightIn!, item.qty, rate);
  return {
    ok: true,
    label: item.label,
    product: item.product,
    quantity: item.qty,
    rate: quote.rate,
    rateUnit: 'sqft',
    amount: quote.amount,
    areaSqft: quote.areaSqft,
    widthIn: item.widthIn,
    heightIn: item.heightIn
  };
}

/** Deterministic, Firestore-safe ID: repeated saves can never duplicate a job. */
export function skFlexExpenseId(billId: string, itemKey: string): string {
  const clean = (value: string) => value.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'x';
  return `skx_${clean(billId)}_${clean(itemKey)}`;
}

export function skFlexExpenseStatus(amount: number, paid: number): SkFlexStatus {
  if (amount <= 0) return paid > 0 ? 'paid' : 'unpaid';
  if (paid >= amount - 0.009) return 'paid';
  if (paid > 0) return 'partial';
  return 'unpaid';
}

export function supplierPaymentTotal(expense: Pick<SkFlexExpense, 'payments'>): number {
  return round2(sum((expense.payments || []).map((p) => p.amount)));
}

/** Recomputes status/paid/balance from the payment records (single source). */
export function withSupplierPaymentTotals(
  expense: SkFlexExpense
): Pick<SkFlexExpense, 'status' | 'paid' | 'balance'> {
  const paid = supplierPaymentTotal(expense);
  return { status: skFlexExpenseStatus(expense.amount, paid), paid, balance: round2(Math.max(0, expense.amount - paid)) };
}

export function activeSkFlexExpenses(expenses: SkFlexExpense[]): SkFlexExpense[] {
  return expenses.filter((e) => !e.reversed);
}

export interface SkFlexSummary {
  totalExpenses: number;
  totalPaid: number;
  outstanding: number;
  todayExpenses: number;
  monthExpenses: number;
  paidCount: number;
  partialCount: number;
  unpaidCount: number;
  count: number;
}

export function skFlexSummary(expenses: SkFlexExpense[], today: string): SkFlexSummary {
  const live = activeSkFlexExpenses(expenses);
  const month = today.slice(0, 7);
  return {
    totalExpenses: round2(sum(live.map((e) => e.amount))),
    totalPaid: round2(sum(live.map((e) => supplierPaymentTotal(e)))),
    outstanding: round2(sum(live.map((e) => Math.max(0, e.amount - supplierPaymentTotal(e))))),
    todayExpenses: round2(sum(live.filter((e) => e.workDate === today).map((e) => e.amount))),
    monthExpenses: round2(sum(live.filter((e) => (e.workDate || '').slice(0, 7) === month).map((e) => e.amount))),
    paidCount: live.filter((e) => skFlexExpenseStatus(e.amount, supplierPaymentTotal(e)) === 'paid').length,
    partialCount: live.filter((e) => skFlexExpenseStatus(e.amount, supplierPaymentTotal(e)) === 'partial').length,
    unpaidCount: live.filter((e) => skFlexExpenseStatus(e.amount, supplierPaymentTotal(e)) === 'unpaid').length,
    count: live.length
  };
}

export interface SkFlexJob {
  expenseId: string;
  billId: string;
  billNumber: string;
  billDate: string;
  customerName: string;
  itemKey: string;
  product: ProductKey;
  label: string;
  itemName?: string;
  dimensions: string;
  quantity: number;
  quote: SkFlexQuote;
  /** True when a supplier expense already exists for this exact line. */
  linked: boolean;
  linkedExpenseId?: string;
}

function itemDimensions(item: BillItem): string {
  if (item.product === 'FRAME') return item.frameSizeLabel || 'Frame';
  if (item.widthEntered != null && item.heightEntered != null) {
    return `${item.widthEntered}×${item.heightEntered} ${item.unit || 'in'}`;
  }
  return `${item.widthIn ?? ''}×${item.heightIn ?? ''} in`;
}

/**
 * Every bill line that can be sent to SK Flex, with its linkage status.
 * Cancelled bills are excluded from selection; saved history is untouched.
 */
export function skFlexJobsForBills(bills: Bill[], expenses: SkFlexExpense[], config: SkFlexRatesConfig): SkFlexJob[] {
  const linked = new Map<string, SkFlexExpense>();
  for (const expense of expenses) {
    if (expense.reversed || !expense.billId || !expense.billItemKey) continue;
    linked.set(skFlexExpenseId(expense.billId, expense.billItemKey), expense);
  }
  const jobs: SkFlexJob[] = [];
  for (const bill of bills) {
    if (bill.status === 'cancelled' || bill.cancelled) continue;
    for (const item of bill.items || []) {
      if (item.product === 'CUSTOM') continue;
      const id = skFlexExpenseId(bill.id, item.key);
      const existing = linked.get(id);
      jobs.push({
        expenseId: id,
        billId: bill.id,
        billNumber: bill.number,
        billDate: bill.date,
        customerName: bill.customer?.name || 'Walk-in Customer',
        itemKey: item.key,
        product: item.product,
        label: item.label,
        itemName: item.itemName,
        dimensions: itemDimensions(item),
        quantity: item.qty,
        quote: quoteBillItem(item, config),
        linked: !!existing,
        linkedExpenseId: existing?.id
      });
    }
  }
  return jobs.sort((a, b) => (a.billDate === b.billDate ? (a.billNumber < b.billNumber ? 1 : -1) : a.billDate < b.billDate ? 1 : -1));
}

export type CashBucket = 'cash' | 'bank' | 'other';

export function cashBucket(method: PaymentMethod): CashBucket {
  if (method === 'Cash') return 'cash';
  if (method === 'UPI' || method === 'Bank Transfer') return 'bank';
  return 'other';
}

function regularExpensePaid(expense: Expense): boolean {
  // Legacy records (no status) were already treated as money spent.
  return expense.paymentStatus !== 'unpaid';
}

export interface CashPosition {
  /** Actual historical customer receipts. Never reduced by expenses. */
  customerReceipts: number;
  cashIn: number;
  bankIn: number;
  otherIn: number;
  supplierPaid: number;
  supplierPaidCash: number;
  supplierPaidBank: number;
  supplierPaidOther: number;
  regularExpensesPaid: number;
  regularPaidCash: number;
  regularPaidBank: number;
  regularPaidOther: number;
  /** Opening cash + all actual receipts − all actual paid expenses. */
  totalPaidOut: number;
  openingCash: number;
  cashBalance: number;
  bankBalance: number;
  otherBalance: number;
  /** Net remaining cash across cash, bank/UPI and other. May be negative. */
  totalAvailable: number;
}

/**
 * Actual-cash view. An unpaid supplier expense never reduces cash; only
 * supplier payments (and regular expenses marked paid) do.
 */
export function cashPosition(
  payments: Payment[],
  regularExpenses: Expense[],
  skflexExpenses: SkFlexExpense[],
  openingCash: number
): CashPosition {
  let cashIn = 0;
  let bankIn = 0;
  let otherIn = 0;
  for (const payment of payments) {
    const bucket = cashBucket(payment.method);
    if (bucket === 'cash') cashIn += payment.amount;
    else if (bucket === 'bank') bankIn += payment.amount;
    else otherIn += payment.amount;
  }

  let supplierPaid = 0;
  let supplierPaidCash = 0;
  let supplierPaidBank = 0;
  let supplierPaidOther = 0;
  // Payments stay in the cash history even if the expense is later reversed:
  // the money did leave the business unless a refund is recorded separately.
  // Only payment records are read here; stale `paid`/`balance` fields from an
  // offline write can never double-count a deduction.
  for (const expense of skflexExpenses) {
    for (const payment of expense.payments || []) {
      supplierPaid += payment.amount;
      const bucket = cashBucket(payment.method);
      if (bucket === 'cash') supplierPaidCash += payment.amount;
      else if (bucket === 'bank') supplierPaidBank += payment.amount;
      else supplierPaidOther += payment.amount;
    }
  }

  let regularExpensesPaid = 0;
  let regularPaidCash = 0;
  let regularPaidBank = 0;
  let regularPaidOther = 0;
  for (const expense of regularExpenses) {
    if (!regularExpensePaid(expense)) continue;
    regularExpensesPaid += expense.amount;
    const bucket = cashBucket(expense.method);
    if (bucket === 'cash') regularPaidCash += expense.amount;
    else if (bucket === 'bank') regularPaidBank += expense.amount;
    else regularPaidOther += expense.amount;
  }

  const opening = Number.isFinite(openingCash) ? openingCash : 0;
  const cashBalance = round2(opening + cashIn - supplierPaidCash - regularPaidCash);
  const bankBalance = round2(bankIn - supplierPaidBank - regularPaidBank);
  // “Other” is still real money received/paid (card, wallet), so keeping it in
  // its own bucket makes totalAvailable exactly opening + receipts − paid out.
  const otherBalance = round2(otherIn - supplierPaidOther - regularPaidOther);
  return {
    customerReceipts: round2(cashIn + bankIn + otherIn),
    cashIn: round2(cashIn),
    bankIn: round2(bankIn),
    otherIn: round2(otherIn),
    supplierPaid: round2(supplierPaid),
    supplierPaidCash: round2(supplierPaidCash),
    supplierPaidBank: round2(supplierPaidBank),
    supplierPaidOther: round2(supplierPaidOther),
    regularExpensesPaid: round2(regularExpensesPaid),
    regularPaidCash: round2(regularPaidCash),
    regularPaidBank: round2(regularPaidBank),
    regularPaidOther: round2(regularPaidOther),
    totalPaidOut: round2(supplierPaid + regularExpensesPaid),
    openingCash: round2(opening),
    cashBalance,
    bankBalance,
    otherBalance,
    totalAvailable: round2(cashBalance + bankBalance + otherBalance)
  };
}

/** Formats dimensions for supplier rows without inventing a unit. */
export function supplierDimensions(expense: SkFlexExpense): string {
  if (expense.product === 'FRAME') {
    return `${expense.frameSizeLabel || 'Frame'}${expense.frameVariant ? ` · ${expense.frameVariant}` : ''}`;
  }
  if (expense.widthIn != null && expense.heightIn != null) {
    return `${round2(expense.widthIn / 12)}×${round2(expense.heightIn / 12)} ft · ${expense.areaSqft ?? 0} sq.ft`;
  }
  return '—';
}

/** Sum of supplier payments actually made on a date (for cash reporting). */
export function supplierPaymentsInRange(expenses: SkFlexExpense[], from: string, to: string): SkFlexPayment[] {
  // Reversed expenses keep their payment history: that money still left cash.
  return expenses.flatMap((expense) =>
    (expense.payments || []).filter((payment) => (!from || payment.date >= from) && (!to || payment.date <= to))
  );
}
