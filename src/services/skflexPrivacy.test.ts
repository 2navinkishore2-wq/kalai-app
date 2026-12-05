import { describe, expect, it } from 'vitest';
import { invoiceItemCell } from './pdf';
import { receiptHtml } from './printer';
import { DEFAULT_SETTINGS } from '../lib/constants';
import type { Bill } from '../lib/types';

const bill: Bill = {
  id: 'bill-secret',
  number: 'KD-2026-0099',
  date: '2026-12-01',
  customerId: null,
  customer: { name: 'Ramesh', phone: '9876543210', address: 'Madurai', email: '' },
  items: [
    {
      key: 'line-1',
      product: 'FLEX',
      label: 'Flex',
      itemName: 'பஞ்சு',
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
      note: '₹16 per sq.ft',
      // Internal supplier data that must never reach a customer document.
      skflexExpense: true,
      skflexVariant: '1.5 Inch'
    }
  ],
  subtotal: 1600,
  discountType: 'amount',
  discountValue: 0,
  discount: 0,
  additionalCharges: 0,
  gstEnabled: false,
  gstRate: 0,
  gstAmount: 0,
  total: 1600,
  paid: 1600,
  balance: 0,
  status: 'paid',
  payments: [{ method: 'Cash', amount: 1600, date: '2026-12-01' }],
  note: '',
  version: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z'
};

describe('customer document privacy', () => {
  it('never prints SK Flex, supplier cost or internal flags on a thermal receipt', () => {
    const html = receiptHtml(bill, DEFAULT_SETTINGS);
    expect(html).toContain('KALAI DIGITAL');
    expect(html).toContain('பஞ்சு');
    expect(html).toContain('₹16.00');
    expect(html).not.toMatch(/SK\s*Flex/i);
    expect(html).not.toMatch(/SK\s*Media/i);
    expect(html).not.toMatch(/supplier/i);
    expect(html).not.toMatch(/internal/i);
    expect(html).not.toMatch(/7\.5/);
    expect(html).not.toMatch(/gross\s+margin|net\s+profit|supplier\s+cost/i);
  });

  it('keeps the A4 item cell free of supplier information', () => {
    const cell = invoiceItemCell(bill.items[0]);
    expect(cell).toContain('Flex');
    expect(cell).toContain('பஞ்சு');
    expect(cell).not.toMatch(/SK\s*Flex|supplier|7\.5|margin/i);
  });
});
