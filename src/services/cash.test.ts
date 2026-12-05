import { beforeEach, describe, expect, it } from 'vitest';
import { LocalDataService } from './localService';
import { createExpense, deleteExpense, updateExpense, type ExpenseInput } from './expenses';
import { createManualSkFlexExpense, recordSupplierPayment } from './skflex';
import { cashPosition, openingSkFlexRates } from '../lib/skflex';
import type { AuditLog, AuthUser, Expense, Payment, SkFlexExpense } from '../lib/types';

const user: AuthUser = { uid: 'owner-1', name: 'Owner', email: 'owner@kalai.test', photoURL: null, isDemo: true };

const shopInput = (overrides: Partial<ExpenseInput> = {}): ExpenseInput => ({
  title: 'Tea',
  category: 'Other',
  amount: 100,
  date: '2026-12-01',
  method: 'Cash',
  notes: '',
  paymentStatus: 'paid',
  ...overrides
});

async function loadCash(svc: LocalDataService, opening = 0) {
  const [payments, expenses, supplierExpenses] = await Promise.all([
    svc.query<Payment>('payments'),
    svc.query<Expense>('expenses'),
    svc.query<SkFlexExpense>('skflexExpenses')
  ]);
  return cashPosition(payments, expenses, supplierExpenses, opening);
}

describe('remaining cash with saved expenses', () => {
  let svc: LocalDataService;

  beforeEach(() => {
    localStorage.clear();
    svc = new LocalDataService();
  });

  it('matches the owner example end to end: ₹2,000 receipts − ₹2,500 paid = −₹500', async () => {
    await svc.set('payments', 'rcpt-1', {
      customerId: null,
      customerName: 'Ramesh',
      billId: null,
      billNumber: '',
      amount: 2000,
      date: '2026-12-01',
      method: 'Cash',
      reference: '',
      note: '',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z'
    });
    await createExpense(svc, shopInput({ title: 'Rent', category: 'Rent', amount: 2500 }), user);

    const cash = await loadCash(svc);
    expect(cash.customerReceipts).toBe(2000);
    expect(cash.regularExpensesPaid).toBe(2500);
    expect(cash.totalAvailable).toBe(-500);
  });

  it('updates after an expense edit, unpaid switch and delete, keeping the audit trail', async () => {
    const created = await createExpense(svc, shopInput({ amount: 100 }), user);
    expect((await loadCash(svc, 1000)).totalAvailable).toBe(900);

    await updateExpense(svc, created, shopInput({ amount: 250 }), user);
    const saved = await svc.get<Expense>('expenses', created.id);
    expect((await loadCash(svc, 1000)).totalAvailable).toBe(750);

    await updateExpense(svc, saved!, shopInput({ amount: 250, paymentStatus: 'unpaid' }), user);
    const unpaid = await svc.get<Expense>('expenses', created.id);
    expect((await loadCash(svc, 1000)).totalAvailable).toBe(1000);

    // Marking it paid again deducts the amount exactly once.
    await updateExpense(svc, unpaid!, shopInput({ amount: 250, paymentStatus: 'paid' }), user);
    expect((await loadCash(svc, 1000)).totalAvailable).toBe(750);

    await deleteExpense(svc, unpaid!, user);
    expect(await svc.get('expenses', created.id)).toBeNull();
    expect((await loadCash(svc, 1000)).totalAvailable).toBe(1000);

    const audit = await svc.query<AuditLog>('auditLogs');
    const actions = audit.filter((a) => a.entityId === created.id).map((a) => a.action);
    expect(actions).toContain('create');
    expect(actions).toContain('update');
    expect(actions).toContain('delete');
  });

  it('does not deduct an unpaid expense until it is marked paid', async () => {
    const created = await createExpense(svc, shopInput({ amount: 800, paymentStatus: 'unpaid' }), user);
    expect((await loadCash(svc, 1000)).totalAvailable).toBe(1000);

    await updateExpense(svc, created, shopInput({ amount: 800, paymentStatus: 'paid' }), user);
    expect((await loadCash(svc, 1000)).totalAvailable).toBe(200);
  });

  it('keeps a reloaded offline store identical and never double-counts supplier payments', async () => {
    await createExpense(svc, shopInput({ amount: 100 }), user);
    const created = await createManualSkFlexExpense(
      svc,
      { product: 'FLEX', width: 10, height: 10, unit: 'ft', quantity: 1, date: '2026-12-01' },
      openingSkFlexRates(),
      user
    );
    expect(created.amount).toBe(750);

    await recordSupplierPayment(svc, created, { amount: 200, date: '2026-12-02', method: 'Cash' }, user);

    // A fresh service instance reads the device store, like an offline app
    // restart or a replayed sync before the server acknowledges the write.
    const reloaded = new LocalDataService();
    const firstLoad = await loadCash(reloaded, 1000);
    expect(firstLoad.supplierPaid).toBe(200);
    expect(firstLoad.totalAvailable).toBe(700);

    const [stored] = await reloaded.query<SkFlexExpense>('skflexExpenses');
    expect(stored.payments).toHaveLength(1);
    const second = await recordSupplierPayment(
      reloaded,
      stored,
      { amount: 550, date: '2026-12-03', method: 'Cash' },
      user
    );
    expect(second.payments).toHaveLength(2);

    const afterSync = await loadCash(new LocalDataService(), 1000);
    expect(afterSync.supplierPaid).toBe(750);
    expect(afterSync.totalAvailable).toBe(150);
    expect((await reloaded.query<SkFlexExpense>('skflexExpenses'))[0].payments).toHaveLength(2);
  });
});
