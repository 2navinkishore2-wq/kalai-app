import { beforeEach, describe, expect, it } from 'vitest';
import { LocalDataService } from './localService';
import { seedWorkspace } from './seed';
import { cancelBill, createBill, updateBill, type BillDraft } from './bills';
import {
  createAutoExpensesForBill,
  createManualSkFlexExpense,
  createSelectedSkFlexExpenses,
  loadSkFlexExpenses,
  loadSkFlexRates,
  recordSupplierPayment,
  reverseSkFlexExpense,
  saveSkFlexRates
} from './skflex';
import { DEFAULT_SETTINGS } from '../lib/constants';
import {
  cashPosition,
  openingSkFlexRates,
  skFlexExpenseId,
  skFlexJobsForBills,
  skFlexSummary
} from '../lib/skflex';
import { profitEstimate } from './analytics';
import { exportBackup, importBackup } from './backup';
import type { AuthUser, Bill, BillItem, ProductConfig } from '../lib/types';

const user: AuthUser = { uid: 'owner-1', name: 'Owner', email: 'owner@kalai.test', photoURL: null, isDemo: true };

const flexItem = (key: string, skflexExpense = false): BillItem => ({
  key,
  product: 'FLEX',
  label: 'Flex',
  widthIn: 120,
  heightIn: 120,
  widthEntered: 10,
  heightEntered: 10,
  unit: 'ft',
  areaSqft: 100,
  chargeableSqft: 100,
  basisSqft: 1,
  rate: 16,
  qty: 1,
  amount: 1600,
  ...(skflexExpense ? { skflexExpense: true } : {})
});

function draft(items: BillItem[], overrides: Partial<BillDraft> = {}): BillDraft {
  return {
    date: '2026-12-01',
    customerId: null,
    customer: { name: 'Ramesh', phone: '', address: '', email: '' },
    items,
    discountType: 'amount',
    discountValue: 0,
    additionalCharges: 0,
    gstEnabled: false,
    gstRate: 18,
    gstInclusive: false,
    payments: [],
    note: '',
    ...overrides
  };
}

function receipt(amount: number) {
  return [{ method: 'Cash' as const, amount, date: '2026-12-01' }];
}

describe('SK Flex supplier expenses', () => {
  let svc: LocalDataService;

  beforeEach(() => {
    localStorage.clear();
    svc = new LocalDataService();
  });

  it('creates an unpaid expense for a ticked bill line and never duplicates it', async () => {
    const bill = await createBill(svc, DEFAULT_SETTINGS, draft([flexItem('line-1', true)], { payments: receipt(1600) }), user);
    const config = openingSkFlexRates();

    const first = await createAutoExpensesForBill(svc, bill, config, user);
    expect(first.created).toBe(1);
    const expenses = await loadSkFlexExpenses(svc);
    expect(expenses).toHaveLength(1);
    expect(expenses[0].id).toBe(skFlexExpenseId(bill.id, 'line-1'));
    expect(expenses[0].amount).toBe(750);
    expect(expenses[0].rate).toBe(7.5);
    expect(expenses[0].rateUnit).toBe('sqft');
    expect(expenses[0].status).toBe('unpaid');
    expect(expenses[0].source).toBe('auto');

    const second = await createAutoExpensesForBill(svc, bill, config, user);
    expect(second.created).toBe(0);
    expect(second.skipped).toBe(1);
    expect(await loadSkFlexExpenses(svc)).toHaveLength(1);
  });

  it('creates nothing when the line was not ticked', async () => {
    const bill = await createBill(svc, DEFAULT_SETTINGS, draft([flexItem('line-1', false)], { payments: receipt(1600) }), user);
    const result = await createAutoExpensesForBill(svc, bill, openingSkFlexRates(), user);
    expect(result.created).toBe(0);
    expect(await loadSkFlexExpenses(svc)).toHaveLength(0);
  });

  it('keeps the customer invoice amount and selling rate intact', async () => {
    const bill = await createBill(svc, DEFAULT_SETTINGS, draft([flexItem('line-1', true)], { payments: receipt(1600) }), user);
    await createAutoExpensesForBill(svc, bill, openingSkFlexRates(), user);
    const stored = await svc.get<Bill>('bills', bill.id);
    expect(stored?.items[0].rate).toBe(16);
    expect(stored?.total).toBe(1600);
    expect(stored?.paid).toBe(1600);
  });

  it('records only the selected pending jobs', async () => {
    const bill = await createBill(
      svc,
      DEFAULT_SETTINGS,
      draft([flexItem('a'), flexItem('b'), flexItem('c')]),
      user
    );
    const config = openingSkFlexRates();
    const jobs = skFlexJobsForBills([bill], [], config);
    expect(jobs).toHaveLength(3);
    const result = await createSelectedSkFlexExpenses(svc, [bill], [jobs[0]], config, user);
    expect(result.created).toBe(1);
    const expenses = await loadSkFlexExpenses(svc);
    expect(expenses).toHaveLength(1);
    expect(expenses[0].billItemKey).toBe(jobs[0].itemKey);

    // Re-selecting the same job (even after reconnect) must not duplicate it.
    const again = await createSelectedSkFlexExpenses(svc, [bill], [jobs[0]], config, user);
    expect(again.created).toBe(0);
    expect(again.skipped).toBe(1);
    expect(await loadSkFlexExpenses(svc)).toHaveLength(1);
  });

  it('does not reduce cash until a supplier payment is recorded', async () => {
    const bill = await createBill(svc, DEFAULT_SETTINGS, draft([flexItem('line-1', true)], { payments: receipt(1600) }), user);
    await createAutoExpensesForBill(svc, bill, openingSkFlexRates(), user);
    const [expense] = await loadSkFlexExpenses(svc);

    const before = cashPosition([], [], [expense], 100);
    expect(before.cashBalance).toBe(100);
    expect(before.customerReceipts).toBe(0);

    const updated = await recordSupplierPayment(svc, expense, { amount: 350, date: '2026-12-02', method: 'Cash', reference: 'C1' }, user);
    const after = cashPosition([], [], [updated], 100);
    expect(after.cashBalance).toBe(-250);
    expect(after.supplierPaid).toBe(350);
  });

  it('refuses overpayment and supports two partial payments totalling the cost', async () => {
    const created = await createManualSkFlexExpense(
      svc,
      { product: 'FLEX', width: 3, height: 2, unit: 'ft', quantity: 1, date: '2026-12-01' },
      openingSkFlexRates(),
      user
    );
    expect(created.amount).toBe(45);

    await expect(recordSupplierPayment(svc, created, { amount: 50, date: '2026-12-02', method: 'Cash' }, user)).rejects.toThrow(/cannot exceed/);

    const first = await recordSupplierPayment(svc, created, { amount: 20, date: '2026-12-02', method: 'Cash' }, user);
    expect(first.status).toBe('partial');
    expect(first.balance).toBe(25);
    const second = await recordSupplierPayment(svc, first, { amount: 25, date: '2026-12-03', method: 'UPI' }, user);
    expect(second.status).toBe('paid');
    expect(second.balance).toBe(0);
    expect(second.payments).toHaveLength(2);

    const cash = cashPosition([], [], [second], 0);
    expect(cash.supplierPaid).toBe(45);
    expect(cash.cashBalance).toBe(-20);
    expect(cash.bankBalance).toBe(-25);
    expect(cash.totalAvailable).toBe(-45);
  });

  it('creates a manual frame expense from the supplied price list', async () => {
    const created = await createManualSkFlexExpense(
      svc,
      { product: 'FRAME', frameWidth: 18, frameHeight: 12, frameVariant: '1 Inch', quantity: 1, date: '2026-12-01' },
      openingSkFlexRates(),
      user
    );
    expect(created.rate).toBe(350);
    expect(created.amount).toBe(350);
    expect(created.billId).toBeNull();
    expect(created.customerName).toBe('');
    expect(created.rateUnit).toBe('piece');
  });

  it('refuses a frame variant with no supplied price', async () => {
    await expect(
      createManualSkFlexExpense(
        svc,
        { product: 'FRAME', frameWidth: 8, frameHeight: 6, frameVariant: '2 Inch', quantity: 1, date: '2026-12-01' },
        openingSkFlexRates(),
        user
      )
    ).rejects.toThrow(/no SK Flex price|Enter the price/i);
  });

  it('keeps an edited SK Flex rate and leaves the customer selling rate alone', async () => {
    await seedWorkspace(svc, 'owner@kalai.test');
    const products = await svc.query<ProductConfig>('productConfigs');
    const flex = products.find((p) => p.key === 'FLEX')!;
    expect(flex.rate).toBe(16);

    const edited = openingSkFlexRates();
    edited.rates.FLEX = 9;
    await saveSkFlexRates(svc, edited, user);

    const reloaded = await loadSkFlexRates(svc);
    expect(reloaded.rates.FLEX).toBe(9);
    const productsAfter = await svc.query<ProductConfig>('productConfigs');
    expect(productsAfter.find((p) => p.key === 'FLEX')?.rate).toBe(16);
  });

  it('leaves a historical expense cost unchanged when rates change', async () => {
    const bill = await createBill(svc, DEFAULT_SETTINGS, draft([flexItem('line-1', true)]), user);
    await createAutoExpensesForBill(svc, bill, openingSkFlexRates(), user);

    const edited = openingSkFlexRates();
    edited.rates.FLEX = 12;
    await saveSkFlexRates(svc, edited, user);

    const [expense] = await loadSkFlexExpenses(svc);
    expect(expense.rate).toBe(7.5);
    expect(expense.amount).toBe(750);
  });

  it('excludes a reversed expense from totals but keeps its payment history', async () => {
    const bill = await createBill(svc, DEFAULT_SETTINGS, draft([flexItem('line-1', true)]), user);
    await createAutoExpensesForBill(svc, bill, openingSkFlexRates(), user);
    const [expense] = await loadSkFlexExpenses(svc);
    const paid = await recordSupplierPayment(svc, expense, { amount: 350, date: '2026-12-02', method: 'Cash' }, user);

    await reverseSkFlexExpense(svc, paid, 'Job cancelled', user);
    const [reversed] = await loadSkFlexExpenses(svc);
    expect(reversed.reversed).toBe(true);
    expect(reversed.reverseReason).toBe('Job cancelled');
    expect(reversed.payments).toHaveLength(1);

    const summary = skFlexSummary([reversed], '2026-12-01');
    expect(summary.totalExpenses).toBe(0);
    expect(summary.outstanding).toBe(0);
    const cash = cashPosition([], [], [reversed], 0);
    // The expense is no longer owed, but the ₹350 already paid still left cash.
    expect(cash.supplierPaid).toBe(350);
    expect(cash.cashBalance).toBe(-350);
  });

  it('allows a reversed job to be re-added without overwriting the old record', async () => {
    const bill = await createBill(svc, DEFAULT_SETTINGS, draft([flexItem('line-1', true)]), user);
    await createAutoExpensesForBill(svc, bill, openingSkFlexRates(), user);
    const [expense] = await loadSkFlexExpenses(svc);
    await reverseSkFlexExpense(svc, expense, 'Correction', user);

    const again = await createAutoExpensesForBill(svc, bill, openingSkFlexRates(), user);
    expect(again.created).toBe(1);
    const all = await loadSkFlexExpenses(svc);
    expect(all).toHaveLength(2);
    expect(all.filter((e) => e.reversed)).toHaveLength(1);
  });

  it('includes SK Flex rates and expenses in backup and restore', async () => {
    await seedWorkspace(svc, 'owner@kalai.test');
    await createManualSkFlexExpense(
      svc,
      { product: 'STAR', width: 10, height: 10, unit: 'ft', quantity: 1, date: '2026-12-01' },
      openingSkFlexRates(),
      user
    );
    const backup = await exportBackup(svc);
    expect(backup.data.skflexRates).toHaveLength(1);
    expect(backup.data.skflexExpenses).toHaveLength(1);

    await svc.clearLocalData();
    const result = await importBackup(svc, JSON.parse(JSON.stringify(backup)));
    expect(result.documents).toBeGreaterThan(0);
    const restored = await loadSkFlexExpenses(svc);
    expect(restored).toHaveLength(1);
    expect(restored[0].amount).toBe(2500);
    expect((await loadSkFlexRates(svc)).rates.STAR).toBe(25);
  });

  it('keeps supplier cost out of a discounted customer total and reports the margin', async () => {
    const line: BillItem = { ...flexItem('line-1', true), rate: 12, amount: 1200 };
    const bill = await createBill(
      svc,
      DEFAULT_SETTINGS,
      draft([line], { discountType: 'amount', discountValue: 200, payments: receipt(500) }),
      user
    );
    // Selling price ₹1,200 less ₹200 discount = ₹1,000 invoice, ₹500 received.
    expect(bill.total).toBe(1000);
    const supplier = await createManualSkFlexExpense(
      svc,
      { product: 'FRAME', frameWidth: 18, frameHeight: 12, frameVariant: '1 Inch', quantity: 1, date: '2026-12-01' },
      openingSkFlexRates(),
      user
    );
    expect(supplier.amount).toBe(350);

    const profit = profitEstimate([bill], [], [], '2026-12-01', '2026-12-01', [supplier]);
    expect(profit.sales).toBe(1000);
    expect(profit.supplierCost).toBe(350);
    expect(profit.grossMargin).toBe(650);
    expect(bill.paid).toBe(500);
    expect(bill.balance).toBe(500);
  });

  it('does not rewrite a supplier expense when the bill line is edited', async () => {
    const bill = await createBill(svc, DEFAULT_SETTINGS, draft([flexItem('line-1', true)]), user);
    await createAutoExpensesForBill(svc, bill, openingSkFlexRates(), user);
    const [before] = await loadSkFlexExpenses(svc);

    const changed: BillItem = { ...flexItem('line-1', true), rate: 20, amount: 2000 };
    const updated = await updateBill(svc, DEFAULT_SETTINGS, bill, draft([changed]), user);
    expect(updated.total).toBe(2000);
    const again = await createAutoExpensesForBill(svc, updated, openingSkFlexRates(), user);
    expect(again.created).toBe(0);

    const after = await loadSkFlexExpenses(svc);
    expect(after).toHaveLength(1);
    expect(after[0].amount).toBe(before.amount);
    expect(after[0].rate).toBe(7.5);
  });

  it('keeps the supplier expense when a bill is cancelled so it can be reversed explicitly', async () => {
    const bill = await createBill(svc, DEFAULT_SETTINGS, draft([flexItem('line-1', true)]), user);
    await createAutoExpensesForBill(svc, bill, openingSkFlexRates(), user);
    await cancelBill(svc, bill, 'Customer cancelled', user);

    const expenses = await loadSkFlexExpenses(svc);
    expect(expenses).toHaveLength(1);
    expect(expenses[0].reversed).toBeUndefined();
    const stored = await svc.get<Bill>('bills', bill.id);
    expect(stored?.status).toBe('cancelled');
  });

  it('imports an older backup that has no SK Flex collections', async () => {
    const old = {
      app: 'KALAI DIGITAL',
      version: 1,
      exportedAt: '2026-01-01T00:00:00.000Z',
      data: {
        customers: [{ id: 'c1', name: 'Ramesh', phone: '', address: '', email: '', notes: '', createdAt: '', updatedAt: '' }],
        bills: [{ id: 'b1', number: 'KD-2025-0001', total: 1600 }]
      }
    };
    const result = await importBackup(svc, old);
    expect(result.documents).toBe(2);
    expect(await loadSkFlexExpenses(svc)).toHaveLength(0);
    expect((await svc.get<{ id: string; name: string }>('customers', 'c1'))?.name).toBe('Ramesh');
  });
});
