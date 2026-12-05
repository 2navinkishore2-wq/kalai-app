/**
 * SK Flex persistence and workflows.
 *
 * - The owner's rate book lives in one account document (`skflexRates/rates`).
 * - Supplier expenses live only in `skflexExpenses`, keyed by a deterministic
 *   ID for automatic jobs so repeated saves/syncs cannot duplicate them.
 * - Supplier payments are appended to the expense, exactly like bill payments,
 *   and every mutation writes an audit entry.
 */

import type {
  AuthUser,
  Bill,
  BillItem,
  PaymentMethod,
  ProductKey,
  SkFlexExpense,
  SkFlexFrameVariant,
  SkFlexPayment,
  SkFlexRatesConfig
} from '../lib/types';
import {
  SK_FLEX_RATES_DOC_ID,
  beadingToFrameVariant,
  computeSkFlexSqft,
  findSkFlexFramePrice,
  normalizeSkFlexRates,
  openingSkFlexRates,
  quoteBillItem,
  skFlexExpenseId,
  skFlexExpenseStatus,
  skFlexRatesDocument,
  supplierPaymentTotal,
  type SkFlexJob,
  type RawSkFlexRates
} from '../lib/skflex';
import { round2 } from '../lib/money';
import { uid } from '../lib/ids';
import type { DataService } from './data';
import { addAudit } from './audit';

const COLLECTION = 'skflexExpenses';
const RATES_COLLECTION = 'skflexRates';

/** Firestore rejects undefined field values; only real values are stored. */
function stripUndefined(doc: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(doc).filter(([, value]) => value !== undefined));
}

export async function loadSkFlexRates(svc: DataService): Promise<SkFlexRatesConfig> {
  const doc = await svc.get<{ id: string } & RawSkFlexRates>(RATES_COLLECTION, SK_FLEX_RATES_DOC_ID);
  return normalizeSkFlexRates(doc);
}

/** Creates the owner's supplied rate book once; never overwrites an edit. */
export async function ensureSkFlexRates(svc: DataService): Promise<void> {
  const existing = await svc.get(RATES_COLLECTION, SK_FLEX_RATES_DOC_ID);
  if (existing) return;
  await svc.set(RATES_COLLECTION, SK_FLEX_RATES_DOC_ID, {
    ...skFlexRatesDocument(openingSkFlexRates()),
    createdAt: new Date().toISOString()
  });
}

export function validateSkFlexRates(config: SkFlexRatesConfig): string | null {
  for (const [key, value] of Object.entries(config.rates)) {
    if (!Number.isFinite(value) || value < 0) return `Enter a valid SK Flex rate for ${key}.`;
  }
  for (const row of config.frames) {
    if (!Number.isFinite(row.width) || row.width <= 0 || !Number.isFinite(row.height) || row.height <= 0) {
      return 'Every frame size needs a width and height greater than zero.';
    }
    for (const [variant, price] of Object.entries(row.prices)) {
      if (price != null && (!Number.isFinite(price) || price < 0)) {
        return `Enter a valid price for ${row.label} · ${variant}, or leave it blank.`;
      }
    }
  }
  return null;
}

export async function saveSkFlexRates(
  svc: DataService,
  config: SkFlexRatesConfig,
  user: AuthUser | null
): Promise<void> {
  const error = validateSkFlexRates(config);
  if (error) throw new Error(error);
  await svc.set(RATES_COLLECTION, SK_FLEX_RATES_DOC_ID, skFlexRatesDocument(config));
  await addAudit(svc, user, {
    entity: 'settings',
    entityId: 'skflex-rates',
    action: 'update',
    summary: `SK Flex expense rates saved — Flex ₹${config.rates.FLEX}, Star ₹${config.rates.STAR}, Sunpack ₹${config.rates.SUNPACK}, Vinyl ₹${config.rates.VINYL}/sq.ft`
  });
}

/** Re-reads the rate book and reports anything that did not stick. */
export async function verifySkFlexRates(svc: DataService, expected: SkFlexRatesConfig): Promise<string[]> {
  const saved = await loadSkFlexRates(svc);
  const problems: string[] = [];
  for (const [key, value] of Object.entries(expected.rates)) {
    const actual = saved.rates[key as keyof SkFlexRatesConfig['rates']];
    if (Math.abs((actual ?? 0) - value) > 0.005) problems.push(`${key} shows ₹${actual} instead of ₹${value}`);
  }
  for (const row of expected.frames) {
    for (const variant of Object.keys(row.prices) as SkFlexFrameVariant[]) {
      const want = row.prices[variant];
      if (want == null) continue;
      const actual = saved.frames.find((r) => r.key === row.key)?.prices[variant];
      if (actual == null || Math.abs(actual - want) > 0.005) {
        problems.push(`${row.label} ${variant} did not save`);
      }
    }
  }
  return problems;
}

export async function loadSkFlexExpenses(svc: DataService): Promise<SkFlexExpense[]> {
  return svc.query<SkFlexExpense>(COLLECTION);
}

function basePayment(method: PaymentMethod): Exclude<PaymentMethod, 'Credit'> {
  return method === 'Credit' ? 'Cash' : method;
}

function expenseDraftFromJob(job: SkFlexJob, bill: Bill): Omit<SkFlexExpense, 'createdAt' | 'updatedAt'> | null {
  if (!job.quote.ok) return null;
  const quote = job.quote;
  const item = (bill.items || []).find((i) => i.key === job.itemKey);
  return {
    id: job.expenseId,
    providerId: 'SK_FLEX',
    billId: bill.id,
    billNumber: bill.number,
    billItemKey: job.itemKey,
    customerName: bill.customer?.name || 'Walk-in Customer',
    workDate: bill.date,
    product: quote.product,
    label: quote.label,
    itemName: item?.itemName,
    widthIn: quote.widthIn,
    heightIn: quote.heightIn,
    unit: item?.unit,
    areaSqft: quote.areaSqft,
    frameSizeLabel: quote.frameSizeLabel,
    frameVariant: quote.frameVariant,
    quantity: quote.quantity,
    rate: quote.rate,
    rateUnit: quote.rateUnit,
    amount: quote.amount,
    status: 'unpaid',
    paid: 0,
    balance: quote.amount,
    payments: [],
    source: 'auto'
  };
}

/**
 * Creates the supplier expense for every bill line the owner ticked.
 * Idempotent: the deterministic ID means a re-save, double click, reconnect or
 * a second device finds the existing expense and adds nothing.
 */
export async function createAutoExpensesForBill(
  svc: DataService,
  bill: Bill,
  config: SkFlexRatesConfig,
  user: AuthUser | null,
  items?: BillItem[]
): Promise<{ created: number; skipped: number; problems: string[] }> {
  let created = 0;
  let skipped = 0;
  const problems: string[] = [];
  for (const item of items || bill.items || []) {
    if (item.skflexExpense !== true || item.product === 'CUSTOM') continue;
    const id = skFlexExpenseId(bill.id, item.key);
    const existing = await svc.get<SkFlexExpense>(COLLECTION, id);
    if (existing && !existing.reversed) {
      skipped += 1;
      continue;
    }
    // A reversed record stays in the audit trail; a re-added job gets a new
    // document instead of overwriting that history.
    const targetId = existing?.reversed ? `${id}_r${uid()}` : id;
    const quote = quoteBillItem(item, config);
    if (!quote.ok) {
      problems.push(`${item.label}: ${quote.reason}`);
      continue;
    }
    const draft = expenseDraftFromJob(
      {
        expenseId: id,
        billId: bill.id,
        billNumber: bill.number,
        billDate: bill.date,
        customerName: bill.customer?.name || 'Walk-in Customer',
        itemKey: item.key,
        product: item.product,
        label: item.label,
        itemName: item.itemName,
        dimensions: '',
        quantity: item.qty,
        quote,
        linked: false
      },
      bill
    );
    if (!draft) continue;
    const now = new Date().toISOString();
    await svc.set(COLLECTION, targetId, stripUndefined({ ...draft, id: targetId, createdAt: now, updatedAt: now }));
    await addAudit(svc, user, {
      entity: 'expense',
      entityId: targetId,
      action: 'create',
      summary: `SK Flex expense for ${bill.number} · ${item.label} — ${draft.amount} (unpaid)`
    });
    created += 1;
  }
  return { created, skipped, problems };
}

/** Expenses created from the Expenses → SK Flex → Pending Jobs selection. */
export async function createSelectedSkFlexExpenses(
  svc: DataService,
  bills: Bill[],
  jobs: SkFlexJob[],
  config: SkFlexRatesConfig,
  user: AuthUser | null
): Promise<{ created: number; skipped: number; problems: string[] }> {
  const byId = new Map(bills.map((b) => [b.id, b]));
  let created = 0;
  let skipped = 0;
  const problems: string[] = [];
  for (const job of jobs) {
    const bill = byId.get(job.billId);
    if (!bill) continue;
    const existing = await svc.get<SkFlexExpense>(COLLECTION, job.expenseId);
    if (existing && !existing.reversed) {
      skipped += 1;
      continue;
    }
    const targetId = existing?.reversed ? `${job.expenseId}_r${uid()}` : job.expenseId;
    const item = (bill.items || []).find((i) => i.key === job.itemKey);
    if (!item) continue;
    const quote = quoteBillItem(item, config);
    if (!quote.ok) {
      problems.push(`${job.billNumber} · ${job.label}: ${quote.reason}`);
      continue;
    }
    const draft = expenseDraftFromJob({ ...job, quote }, bill);
    if (!draft) continue;
    const now = new Date().toISOString();
    await svc.set(COLLECTION, targetId, stripUndefined({ ...draft, id: targetId, createdAt: now, updatedAt: now }));
    await addAudit(svc, user, {
      entity: 'expense',
      entityId: targetId,
      action: 'create',
      summary: `SK Flex expense for ${bill.number} · ${item.label} — ${draft.amount} (unpaid)`
    });
    created += 1;
  }
  return { created, skipped, problems };
}

export interface ManualSkFlexInput {
  product: ProductKey;
  width?: number;
  height?: number;
  unit?: 'in' | 'cm' | 'ft';
  frameWidth?: number;
  frameHeight?: number;
  frameVariant?: SkFlexFrameVariant;
  quantity: number;
  /** Per-job override; falls back to the saved SK Flex rate when omitted. */
  rate?: number;
  description?: string;
  date: string;
  reference?: string;
  notes?: string;
  paidNow?: boolean;
  paymentMethod?: PaymentMethod;
}

export function validateManualSkFlex(input: ManualSkFlexInput, config: SkFlexRatesConfig): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) return 'Choose a valid work date.';
  if (!Number.isFinite(input.quantity) || input.quantity <= 0) return 'Enter a quantity greater than zero.';
  if (input.product === 'FRAME') {
    if (!Number.isFinite(input.frameWidth) || !Number.isFinite(input.frameHeight)) return 'Choose a frame size.';
    const price = input.rate ?? findSkFlexFramePrice(config, input.frameWidth!, input.frameHeight!, input.frameVariant || 'Beeding');
    if (price == null || !(price >= 0)) return 'That frame size/variant has no SK Flex price. Enter the price or set it in Products & Rates.';
    return null;
  }
  if (!['FLEX', 'STAR', 'SUNPACK', 'VINYL'].includes(input.product)) return 'Choose a supported SK Flex product.';
  if (!Number.isFinite(input.width) || (input.width || 0) <= 0 || !Number.isFinite(input.height) || (input.height || 0) <= 0) {
    return 'Enter a width and height greater than zero.';
  }
  const rate = input.rate ?? config.rates[input.product as 'FLEX' | 'STAR' | 'SUNPACK' | 'VINYL'];
  if (!(rate > 0)) return 'Enter an SK Flex rate greater than zero, or set it in Products & Rates.';
  return null;
}

export async function createManualSkFlexExpense(
  svc: DataService,
  input: ManualSkFlexInput,
  config: SkFlexRatesConfig,
  user: AuthUser | null
): Promise<SkFlexExpense> {
  const error = validateManualSkFlex(input, config);
  if (error) throw new Error(error);
  const now = new Date().toISOString();
  const id = `skx_manual_${uid()}`;
  const quantity = input.quantity;

  let amount = 0;
  let rate = 0;
  let rateUnit: 'sqft' | 'piece' = 'sqft';
  let widthIn: number | undefined;
  let heightIn: number | undefined;
  let areaSqft: number | undefined;
  let frameSizeLabel: string | undefined;
  let frameVariant: SkFlexFrameVariant | undefined;

  if (input.product === 'FRAME') {
    frameVariant = input.frameVariant || 'Beeding';
    const price = input.rate ?? findSkFlexFramePrice(config, input.frameWidth!, input.frameHeight!, frameVariant);
    if (price == null) throw new Error('That frame variant has no SK Flex price. Enter the actual price used.');
    rate = round2(price);
    rateUnit = 'piece';
    amount = round2(rate * quantity);
    frameSizeLabel = `${input.frameWidth}×${input.frameHeight} in`;
  } else {
    const unit = input.unit || 'ft';
    const factor = unit === 'ft' ? 12 : unit === 'cm' ? 1 / 2.54 : 1;
    widthIn = round2((input.width || 0) * factor);
    heightIn = round2((input.height || 0) * factor);
    rate = round2(input.rate ?? config.rates[input.product as 'FLEX' | 'STAR' | 'SUNPACK' | 'VINYL']);
    const quote = computeSkFlexSqft(widthIn, heightIn, quantity, rate);
    amount = quote.amount;
    areaSqft = quote.areaSqft;
  }

  if (!(amount >= 0)) throw new Error('The expense amount is not valid.');

  const payments: SkFlexPayment[] = [];
  if (input.paidNow) {
    if (!(amount > 0)) throw new Error('Enter an expense amount greater than zero before marking it paid.');
    payments.push({
      id: `skp_${uid()}`,
      amount,
      date: input.date,
      method: basePayment(input.paymentMethod || 'Cash'),
      reference: (input.reference || '').trim(),
      createdAt: now
    });
  }
  const paid = supplierPaymentTotal({ payments });
  const doc: SkFlexExpense = {
    id,
    providerId: 'SK_FLEX',
    billId: null,
    billNumber: '',
    billItemKey: null,
    customerName: '',
    workDate: input.date,
    product: input.product,
    label: input.product === 'FRAME' ? 'Frame' : input.product.charAt(0) + input.product.slice(1).toLowerCase(),
    widthIn,
    heightIn,
    unit: input.unit,
    areaSqft,
    frameSizeLabel,
    frameVariant,
    quantity,
    rate,
    rateUnit,
    amount,
    status: skFlexExpenseStatus(amount, paid),
    paid,
    balance: round2(Math.max(0, amount - paid)),
    payments,
    source: 'manual',
    description: (input.description || '').trim() || undefined,
    reference: (input.reference || '').trim() || undefined,
    notes: (input.notes || '').trim() || undefined,
    createdAt: now,
    updatedAt: now
  };
  await svc.set(COLLECTION, id, stripUndefined(doc as unknown as Record<string, unknown>));
  await addAudit(svc, user, {
    entity: 'expense',
    entityId: id,
    action: 'create',
    summary: `Manual SK Flex expense — ${doc.label} ${quantity} × ₹${rate} = ${amount}${input.paidNow ? ' (paid)' : ' (unpaid)'}`
  });
  return doc;
}

/** Adds a supplier payment. Overpayment is refused; cash moves only here. */
export async function recordSupplierPayment(
  svc: DataService,
  expense: SkFlexExpense,
  payment: { amount: number; date: string; method: PaymentMethod; reference?: string },
  user: AuthUser | null
): Promise<SkFlexExpense> {
  if (expense.reversed) throw new Error('A reversed SK Flex expense cannot receive payments.');
  if (!Number.isFinite(payment.amount) || payment.amount <= 0) throw new Error('Enter a supplier payment greater than zero.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(payment.date)) throw new Error('Choose a valid payment date.');
  // Re-read so a payment recorded on another device is included in the
  // overpayment check and cannot be silently overwritten.
  const fresh = (await svc.get<SkFlexExpense>(COLLECTION, expense.id)) || expense;
  if (fresh.reversed) throw new Error('A reversed SK Flex expense cannot receive payments.');
  const paid = supplierPaymentTotal(fresh);
  const balance = round2(Math.max(0, fresh.amount - paid));
  if (payment.amount > balance + 0.009) throw new Error(`Payment cannot exceed the supplier balance of ₹${balance}.`);
  const entry: SkFlexPayment = {
    id: `skp_${uid()}`,
    amount: round2(payment.amount),
    date: payment.date,
    method: basePayment(payment.method),
    reference: (payment.reference || '').trim(),
    createdAt: new Date().toISOString()
  };
  const payments = [...(fresh.payments || []), entry];
  const nextPaid = supplierPaymentTotal({ payments });
  const nextBalance = round2(Math.max(0, fresh.amount - nextPaid));
  await svc.set(COLLECTION, fresh.id, {
    payments,
    paid: nextPaid,
    balance: nextBalance,
    status: skFlexExpenseStatus(fresh.amount, nextPaid)
  });
  await addAudit(svc, user, {
    entity: 'expense',
    entityId: fresh.id,
    action: 'payment',
    summary: `SK Flex payment ₹${entry.amount} (${entry.method}) — ${fresh.label}${fresh.billNumber ? ` · ${fresh.billNumber}` : ''}`
  });
  return { ...fresh, payments, paid: nextPaid, balance: nextBalance, status: skFlexExpenseStatus(fresh.amount, nextPaid) };
}

/**
 * Correction workflow: keeps the record and its payment history, excludes it
 * from totals and marks it reversed with a reason.
 */
export async function reverseSkFlexExpense(
  svc: DataService,
  expense: SkFlexExpense,
  reason: string,
  user: AuthUser | null
): Promise<void> {
  if (expense.reversed) return;
  await svc.set(COLLECTION, expense.id, {
    reversed: true,
    reversedAt: new Date().toISOString(),
    reverseReason: reason.trim() || 'Reversed by owner'
  });
  await addAudit(svc, user, {
    entity: 'expense',
    entityId: expense.id,
    action: 'cancel',
    summary: `SK Flex expense reversed — ${expense.label} ₹${expense.amount}${expense.billNumber ? ` · ${expense.billNumber}` : ''}: ${reason.trim() || 'no reason given'}`
  });
}

/** Variant helper shared by the billing screen and manual entry. */
export function variantForBeading(beading?: string | null): SkFlexFrameVariant {
  return beadingToFrameVariant(beading);
}
