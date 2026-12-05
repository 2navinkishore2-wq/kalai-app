import { describe, expect, it } from 'vitest';
import type { Bill, BillItem, Expense, Payment, SkFlexExpense } from './types';
import {
  SK_FLEX_FRAME_SEED,
  SK_FLEX_FRAME_VARIANTS,
  beadingToFrameVariant,
  cashPosition,
  computeSkFlexSqft,
  findSkFlexFramePrice,
  normalizeSkFlexRates,
  openingSkFlexRates,
  quoteBillItem,
  skFlexExpenseId,
  skFlexExpenseStatus,
  skFlexJobsForBills,
  skFlexSummary,
  skFlexFrameKey,
  supplierDimensions,
  withSupplierPaymentTotals
} from './skflex';

const config = openingSkFlexRates();

function item(overrides: Partial<BillItem> = {}): BillItem {
  return {
    key: 'line-1',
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
    ...overrides
  };
}

function bill(id: string, items: BillItem[]): Bill {
  return {
    id,
    number: `KD-${id}`,
    date: '2026-12-01',
    customerId: null,
    customer: { name: 'Ramesh', phone: '', address: '', email: '' },
    items,
    subtotal: 0,
    discountType: 'amount',
    discountValue: 0,
    discount: 0,
    additionalCharges: 0,
    gstEnabled: false,
    gstRate: 0,
    gstAmount: 0,
    total: 0,
    paid: 0,
    balance: 0,
    status: 'paid',
    payments: [],
    version: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z'
  };
}

function expense(overrides: Partial<SkFlexExpense> = {}): SkFlexExpense {
  return {
    id: 'e1',
    providerId: 'SK_FLEX',
    billId: null,
    billNumber: '',
    billItemKey: null,
    customerName: '',
    workDate: '2026-12-01',
    product: 'FLEX',
    label: 'Flex',
    widthIn: 120,
    heightIn: 120,
    areaSqft: 100,
    quantity: 1,
    rate: 7.5,
    rateUnit: 'sqft',
    amount: 750,
    status: 'unpaid',
    paid: 0,
    balance: 750,
    payments: [],
    source: 'manual',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides
  };
}

describe('SK Flex opening rate book', () => {
  it('uses the owner-supplied expense rates, not selling rates', () => {
    expect(config.rates).toEqual({ FLEX: 7.5, STAR: 25, SUNPACK: 25, VINYL: 25 });
  });

  it('stores exactly the 19 supplied frame sizes and four variants', () => {
    expect(config.frames).toHaveLength(19);
    expect(SK_FLEX_FRAME_VARIANTS).toEqual(['Beeding', '1 Inch', '1.5 Inch', '2 Inch']);
    expect(SK_FLEX_FRAME_SEED.map((f) => f.label)).toEqual([
      '8×6', '10×8', '12×8', '12×10', '10×15', '12×15', '12×18', '12×24', '12×30', '12×36',
      '16×20', '16×24', '18×24', '20×24', '20×30', '24×36', '30×40', '36×40', '36×48'
    ]);
  });

  it('keeps missing variants as not supplied, never ₹0', () => {
    expect(findSkFlexFramePrice(config, 8, 6, '1.5 Inch')).toBeNull();
    expect(findSkFlexFramePrice(config, 12, 8, '2 Inch')).toBeNull();
    expect(findSkFlexFramePrice(config, 12, 18, '2 Inch')).toBe(450);
  });

  it('prices every supplied variant exactly as the owner chart', () => {
    const expected: Record<string, Partial<Record<(typeof SK_FLEX_FRAME_VARIANTS)[number], number>>> = {
      '8x6': { Beeding: 70, '1 Inch': 130 },
      '10x8': { Beeding: 110, '1 Inch': 175 },
      '8x12': { Beeding: 125, '1 Inch': 200, '1.5 Inch': 240 },
      '10x12': { Beeding: 170, '1 Inch': 250, '1.5 Inch': 290 },
      '10x15': { Beeding: 190, '1 Inch': 260, '1.5 Inch': 300 },
      '12x15': { Beeding: 225, '1 Inch': 275, '1.5 Inch': 330 },
      '12x18': { Beeding: 255, '1 Inch': 350, '1.5 Inch': 400, '2 Inch': 450 },
      '12x24': { Beeding: 420, '1 Inch': 560, '1.5 Inch': 610, '2 Inch': 660 },
      '12x30': { Beeding: 500, '1 Inch': 675, '1.5 Inch': 775, '2 Inch': 825 },
      '12x36': { Beeding: 620, '1 Inch': 740, '1.5 Inch': 835, '2 Inch': 940 },
      '16x20': { Beeding: 565, '1 Inch': 670, '1.5 Inch': 770, '2 Inch': 910 },
      '16x24': { Beeding: 675, '1 Inch': 775, '1.5 Inch': 880, '2 Inch': 1020 },
      '18x24': { Beeding: 760, '1 Inch': 870, '1.5 Inch': 970, '2 Inch': 1120 },
      '20x24': { Beeding: 850, '1 Inch': 950, '1.5 Inch': 1050, '2 Inch': 1200 },
      '20x30': { Beeding: 1050, '1 Inch': 1160, '1.5 Inch': 1310, '2 Inch': 1600 },
      '24x36': { Beeding: 1515, '1 Inch': 1720, '1.5 Inch': 2110, '2 Inch': 2500 },
      '30x40': { Beeding: 2150, '1 Inch': 2680, '1.5 Inch': 2850, '2 Inch': 3350 },
      '36x40': { Beeding: 2550, '1 Inch': 3200, '1.5 Inch': 3500, '2 Inch': 3950 },
      '36x48': { Beeding: 3050, '1 Inch': 3850, '1.5 Inch': 4300, '2 Inch': 4800 }
    };
    for (const [key, prices] of Object.entries(expected)) {
      const [min, max] = key.split('x').map(Number);
      for (const variant of SK_FLEX_FRAME_VARIANTS) {
        const want = prices[variant];
        const got = findSkFlexFramePrice(config, min, max, variant);
        if (want == null) expect(got).toBeNull();
        else expect(got).toBe(want);
      }
    }
  });

  it('never folds Beeding into the 1 Inch column', () => {
    expect(findSkFlexFramePrice(config, 12, 18, 'Beeding')).toBe(255);
    expect(findSkFlexFramePrice(config, 12, 18, '1 Inch')).toBe(350);
  });

  it('maps the bill beading choice onto the supplied variant', () => {
    expect(beadingToFrameVariant('1 inch')).toBe('1 Inch');
    expect(beadingToFrameVariant('1½ inches')).toBe('1.5 Inch');
    expect(beadingToFrameVariant('2 inches')).toBe('2 Inch');
    expect(beadingToFrameVariant('Beeding')).toBe('Beeding');
    expect(beadingToFrameVariant(undefined)).toBe('1 Inch');
  });
});

describe('SK Flex normalisation', () => {
  it('starts from the supplied list when nothing is saved', () => {
    const normalized = normalizeSkFlexRates(null);
    expect(normalized.rates.FLEX).toBe(7.5);
    expect(normalized.frames).toHaveLength(19);
  });

  it('keeps saved rates and prices, fills only missing values', () => {
    const normalized = normalizeSkFlexRates({
      rates: { FLEX: 9 },
      frames: [
        { key: '12x18', label: '12×18', width: 12, height: 18, prices: { '1 Inch': 360 } },
        { key: '40x60', label: '40×60', width: 40, height: 60, prices: { Beeding: 9000 } }
      ]
    });
    expect(normalized.rates.FLEX).toBe(9);
    expect(normalized.rates.STAR).toBe(25);
    expect(findSkFlexFramePrice(normalized, 12, 18, '1 Inch')).toBe(360);
    expect(findSkFlexFramePrice(normalized, 12, 18, '1.5 Inch')).toBe(400);
    expect(normalized.frames.find((f) => f.key === '40x60')?.prices.Beeding).toBe(9000);
    expect(normalized.frames).toHaveLength(20);
  });

  it('uses a min×max key so both orientations match the shop frame sizes', () => {
    expect(skFlexFrameKey(18, 12)).toBe('12x18');
    expect(skFlexFrameKey(12, 18)).toBe('12x18');
  });
});

describe('SK Flex square-foot and frame quotes', () => {
  it('prices Flex 10×10 ft at ₹750', () => {
    expect(computeSkFlexSqft(120, 120, 1, 7.5)).toEqual({ areaSqft: 100, rate: 7.5, quantity: 1, amount: 750 });
  });

  it('prices Flex 3×2 ft at ₹45', () => {
    expect(computeSkFlexSqft(36, 24, 1, 7.5).amount).toBe(45);
  });

  it('prices Star 10×10 ft at ₹2,500', () => {
    expect(computeSkFlexSqft(120, 120, 1, 25).amount).toBe(2500);
  });

  it('prices Sunpack and Vinyl at ₹25/sq.ft', () => {
    expect(computeSkFlexSqft(120, 120, 1, config.rates.SUNPACK).amount).toBe(2500);
    expect(computeSkFlexSqft(120, 120, 1, config.rates.VINYL).amount).toBe(2500);
  });

  it('converts inches before applying the square-foot rate', () => {
    expect(computeSkFlexSqft(24, 36, 1, 7.5).areaSqft).toBe(6);
    expect(computeSkFlexSqft(24, 36, 1, 7.5).amount).toBe(45);
  });

  it('applies quantity and keeps two-decimal rounding', () => {
    expect(computeSkFlexSqft(120, 120, 2, 7.5).amount).toBe(1500);
    expect(computeSkFlexSqft(13, 17, 1, 7.5).amount).toBe(11.48);
  });

  it('quotes a bill line from the SK Flex rate, never the selling rate', () => {
    const quote = quoteBillItem(item(), config);
    expect(quote.ok).toBe(true);
    if (quote.ok) expect(quote.amount).toBe(750);
  });

  it('quotes a 12×18 frame at ₹350 for 1 Inch and ₹255 for Beeding', () => {
    const oneInch = quoteBillItem(item({ product: 'FRAME', label: 'Frame', frameSizeLabel: '18×12 in', beading: '1 inch', skflexVariant: '1 Inch', rate: 1200, qty: 1 }), config);
    expect(oneInch.ok).toBe(true);
    if (oneInch.ok) expect(oneInch.amount).toBe(350);
    const beeding = quoteBillItem(item({ product: 'FRAME', label: 'Frame', frameSizeLabel: '12×18 in', beading: 'Beading', skflexVariant: 'Beeding', rate: 1200, qty: 2 }), config);
    expect(beeding.ok).toBe(true);
    if (beeding.ok) expect(beeding.amount).toBe(510);
  });

  it('refuses a frame variant that was not priced', () => {
    const quote = quoteBillItem(item({ product: 'FRAME', label: 'Frame', frameSizeLabel: '8×6 in', skflexVariant: '2 Inch', qty: 1 }), config);
    expect(quote.ok).toBe(false);
  });
});

describe('SK Flex statuses and IDs', () => {
  it('classifies unpaid, partial and paid', () => {
    expect(skFlexExpenseStatus(350, 0)).toBe('unpaid');
    expect(skFlexExpenseStatus(350, 200)).toBe('partial');
    expect(skFlexExpenseStatus(350, 350)).toBe('paid');
  });

  it('computes paid/balance from the payment records only', () => {
    const totals = withSupplierPaymentTotals(
      expense({ payments: [{ id: 'p1', amount: 200, date: '2026-12-01', method: 'Cash', reference: '', createdAt: '' }] })
    );
    expect(totals).toEqual({ paid: 200, balance: 550, status: 'partial' });
  });

  it('builds a stable, Firestore-safe ID for a bill line', () => {
    expect(skFlexExpenseId('bill_1', 'it_abc')).toBe('skx_bill_1_it_abc');
    expect(skFlexExpenseId('a/b', 'x.y')).toBe('skx_a-b_x-y');
  });
});

describe('SK Flex pending jobs', () => {
  it('lists every eligible line with its link status', () => {
    const b = bill('b1', [
      item({ key: 'flex-1' }),
      item({ key: 'frame-1', product: 'FRAME', label: 'Frame', frameSizeLabel: '12×18 in', beading: '1 inch', qty: 1, amount: 1600 }),
      item({ key: 'custom-1', product: 'CUSTOM', label: 'Banner', qty: 1, amount: 100 })
    ]);
    const linked = expense({ id: skFlexExpenseId('b1', 'flex-1'), billId: 'b1', billItemKey: 'flex-1' });
    const jobs = skFlexJobsForBills([b], [linked], config);
    expect(jobs).toHaveLength(2);
    expect(jobs.find((j) => j.itemKey === 'flex-1')?.linked).toBe(true);
    expect(jobs.find((j) => j.itemKey === 'frame-1')?.linked).toBe(false);
    expect(jobs.some((j) => j.itemKey === 'custom-1')).toBe(false);
  });

  it('excludes cancelled bills from selection', () => {
    const b = { ...bill('b2', [item({ key: 'line-9' })]), status: 'cancelled' as const, cancelled: true };
    expect(skFlexJobsForBills([b], [], config)).toHaveLength(0);
  });
});

describe('SK Flex totals and cash tracking', () => {
  it('summarises expenses, payments and payable', () => {
    const summary = skFlexSummary(
      [
        expense({ id: 'a', amount: 750, payments: [{ id: 'p', amount: 750, date: '2026-12-01', method: 'Cash', reference: '', createdAt: '' }] }),
        expense({ id: 'b', amount: 350 }),
        expense({ id: 'c', amount: 45 }),
        expense({ id: 'rev', amount: 1000, reversed: true })
      ],
      '2026-12-01'
    );
    expect(summary.totalExpenses).toBe(1145);
    expect(summary.totalPaid).toBe(750);
    expect(summary.outstanding).toBe(395);
    expect(summary.todayExpenses).toBe(1145);
    expect(summary.count).toBe(3);
  });

  it('never reduces cash for an unpaid expense', () => {
    const cash = cashPosition([], [], [expense({ amount: 750 })], 0);
    expect(cash.cashBalance).toBe(0);
    expect(cash.totalAvailable).toBe(0);
  });

  it('reduces cash once, only when the supplier is actually paid', () => {
    const paid = expense({
      amount: 350,
      status: 'paid',
      paid: 350,
      balance: 0,
      payments: [{ id: 'p', amount: 350, date: '2026-12-02', method: 'Cash', reference: '', createdAt: '' }]
    });
    const cash = cashPosition(
      [{ id: 'r1', customerId: null, customerName: 'x', billId: null, billNumber: '', amount: 1600, date: '2026-12-01', method: 'Cash', reference: '', note: '', createdAt: '', updatedAt: '' }],
      [],
      [paid],
      0
    );
    expect(cash.customerReceipts).toBe(1600);
    expect(cash.supplierPaid).toBe(350);
    expect(cash.cashBalance).toBe(1250);
  });

  it('counts two partial payments as their total, not double', () => {
    const partiallyPaid = expense({
      amount: 350,
      payments: [
        { id: 'p1', amount: 200, date: '2026-12-02', method: 'Cash', reference: '', createdAt: '' },
        { id: 'p2', amount: 150, date: '2026-12-03', method: 'Cash', reference: '', createdAt: '' }
      ]
    });
    const cash = cashPosition([], [], [partiallyPaid], 500);
    expect(cash.supplierPaid).toBe(350);
    expect(cash.cashBalance).toBe(150);
  });

  it('keeps legacy shop expenses paid and excludes explicitly unpaid ones', () => {
    const legacy = { id: 'e1', title: 'Tea', category: 'Other' as const, amount: 100, date: '2026-12-01', method: 'Cash' as const, notes: '', createdAt: '', updatedAt: '' };
    const unpaid: Expense = { ...legacy, id: 'e2', amount: 500, paymentStatus: 'unpaid' as const };
    const cash = cashPosition([], [legacy, unpaid], [], 0);
    expect(cash.regularExpensesPaid).toBe(100);
    expect(cash.cashBalance).toBe(-100);
  });

  it('keeps bank/UPI separate from physical cash', () => {
    const payments: Payment[] = [
      { id: 'a', customerId: null, customerName: '', billId: null, billNumber: '', amount: 1000, date: '2026-12-01', method: 'UPI', reference: '', note: '', createdAt: '', updatedAt: '' },
      { id: 'b', customerId: null, customerName: '', billId: null, billNumber: '', amount: 500, date: '2026-12-01', method: 'Cash', reference: '', note: '', createdAt: '', updatedAt: '' }
    ];
    const cash = cashPosition(payments, [], [], 200);
    expect(cash.cashBalance).toBe(700);
    expect(cash.bankBalance).toBe(1000);
    expect(cash.totalAvailable).toBe(1700);
  });

  it('describes supplier rows without inventing a customer price', () => {
    expect(supplierDimensions(expense({ product: 'FRAME', frameSizeLabel: '12×18 in', frameVariant: '1 Inch' }))).toBe('12×18 in · 1 Inch');
    expect(supplierDimensions(expense())).toBe('10×10 ft · 100 sq.ft');
  });
});

describe('Remaining cash after paid expenses', () => {
  const shopExpense = (overrides: Partial<Expense> = {}): Expense => ({
    id: 'shop-1',
    title: 'Tea',
    category: 'Other',
    amount: 100,
    date: '2026-12-01',
    method: 'Cash',
    notes: '',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides
  });

  const receipt = (amount: number, method: Payment['method'] = 'Cash'): Payment => ({
    id: `r-${amount}-${method}`,
    customerId: null,
    customerName: 'Ramesh',
    billId: null,
    billNumber: '',
    amount,
    date: '2026-12-01',
    method,
    reference: '',
    note: '',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z'
  });

  it('shows receipts ₹2,000 − paid expenses ₹2,500 = −₹500, not zero', () => {
    const cash = cashPosition([receipt(2000)], [shopExpense({ amount: 2500 })], [], 0);
    expect(cash.customerReceipts).toBe(2000);
    expect(cash.regularExpensesPaid).toBe(2500);
    expect(cash.totalPaidOut).toBe(2500);
    expect(cash.totalAvailable).toBe(-500);
    expect(cash.cashBalance).toBe(-500);
  });

  it('matches the owner examples B and C', () => {
    const exampleB = cashPosition([receipt(5000)], [shopExpense({ amount: 1500 })], [], 0);
    expect(exampleB.totalAvailable).toBe(3500);

    const unpaidSkFlex = expense({ id: 'sk-c', amount: 750 });
    const exampleCBefore = cashPosition([receipt(1000)], [], [unpaidSkFlex], 0);
    expect(exampleCBefore.totalAvailable).toBe(1000);

    const paidSkFlex = expense({
      id: 'sk-c',
      amount: 750,
      payments: [{ id: 'p-c', amount: 750, date: '2026-12-02', method: 'Cash', reference: '', createdAt: '' }]
    });
    const exampleCAfter = cashPosition([receipt(1000)], [], [paidSkFlex], 0);
    expect(exampleCAfter.totalAvailable).toBe(250);
  });

  it('handles positive and exactly-zero balances', () => {
    const positive = cashPosition([receipt(2000)], [shopExpense({ amount: 500 })], [], 0);
    expect(positive.totalAvailable).toBe(1500);
    const zero = cashPosition([receipt(500)], [shopExpense({ amount: 500 })], [], 0);
    expect(zero.totalAvailable).toBe(0);
    expect(Object.is(zero.totalAvailable, -0)).toBe(false);
  });

  it('includes the opening balance exactly once', () => {
    const cash = cashPosition([receipt(2000)], [shopExpense({ amount: 500 })], [], 1000);
    expect(cash.openingCash).toBe(1000);
    expect(cash.totalAvailable).toBe(2500);
  });

  it('never deducts an unpaid expense until it is marked paid, then deducts once', () => {
    const unpaid = shopExpense({ amount: 800, paymentStatus: 'unpaid' });
    const before = cashPosition([], [unpaid], [], 1000);
    expect(before.regularExpensesPaid).toBe(0);
    expect(before.totalAvailable).toBe(1000);

    const paid = { ...unpaid, paymentStatus: 'paid' as const };
    const after = cashPosition([], [paid], [], 1000);
    expect(after.regularExpensesPaid).toBe(800);
    expect(after.totalAvailable).toBe(200);
  });

  it('treats legacy expenses without a status as already paid', () => {
    const legacy = shopExpense({ amount: 300 });
    const explicitlyUnpaid = shopExpense({ id: 'shop-2', amount: 700, paymentStatus: 'unpaid' });
    const cash = cashPosition([], [legacy, explicitlyUnpaid], [], 0);
    expect(cash.regularExpensesPaid).toBe(300);
    expect(cash.totalAvailable).toBe(-300);
  });

  it('recalculates when a paid expense is edited, unpaid or deleted', () => {
    const original = shopExpense({ amount: 1000, paymentStatus: 'paid' });
    expect(cashPosition([], [original], [], 0).totalAvailable).toBe(-1000);

    const edited = { ...original, amount: 1250 };
    expect(cashPosition([], [edited], [], 0).totalAvailable).toBe(-1250);

    const markedUnpaid = { ...edited, paymentStatus: 'unpaid' as const };
    expect(cashPosition([], [markedUnpaid], [], 0).totalAvailable).toBe(0);

    expect(cashPosition([], [], [], 0).totalAvailable).toBe(0);
  });

  it('uses payment records, so stale paid fields from an offline write cannot double-deduct', () => {
    const stale = expense({ amount: 750, status: 'paid', paid: 750, balance: 0, payments: [] });
    expect(cashPosition([], [], [stale], 0).supplierPaid).toBe(0);
    expect(cashPosition([], [], [stale], 0).totalAvailable).toBe(0);

    const staleUnpaidButActuallyPaid = expense({
      amount: 750,
      status: 'unpaid',
      paid: 0,
      balance: 750,
      payments: [{ id: 'p1', amount: 250, date: '2026-12-02', method: 'Cash', reference: '', createdAt: '' }]
    });
    const cash = cashPosition([], [], [staleUnpaidButActuallyPaid], 0);
    expect(cash.supplierPaid).toBe(250);
    expect(cash.totalAvailable).toBe(-250);
  });

  it('counts Other receipts and Other paid expenses in the remaining balance', () => {
    const cash = cashPosition(
      [receipt(500, 'Other')],
      [shopExpense({ amount: 200, method: 'Other' })],
      [],
      0
    );
    expect(cash.otherIn).toBe(500);
    expect(cash.regularPaidOther).toBe(200);
    expect(cash.otherBalance).toBe(300);
    expect(cash.totalAvailable).toBe(300);
  });

  it('keeps actual receipts unchanged while net cash turns negative', () => {
    const cash = cashPosition([receipt(2000)], [shopExpense({ amount: 2500 })], [], 0);
    expect(cash.customerReceipts).toBe(2000);
    expect(cash.cashIn).toBe(2000);
    expect(cash.totalAvailable).toBe(-500);
  });
});
