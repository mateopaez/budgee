import type { RecurringCadence } from '../models';
import { makeTransaction } from '../testing/factories';
import {
  currentDueDate,
  detectRecurringPayments,
  dueDateToStore,
  monthlyEquivalent,
  nextDueDate,
  normaliseMerchant,
  yearlyBillsTotal,
} from './recurring.util';

const TODAY = '2026-09-08';

describe('recurring payment heuristic', () => {
  it('normalises merchant strings before grouping', () => {
    expect(normaliseMerchant('SQ *STREAMLY 00123')).toBe('sq streamly');
    expect(normaliseMerchant('Streamly')).toBe('streamly');
  });

  it('detects a monthly subscription from repeated charges', () => {
    const payments = detectRecurringPayments(
      [
        makeTransaction({ id: '1', merchant: 'Streamly', amountCents: 1_899, date: '2026-07-05' }),
        makeTransaction({ id: '2', merchant: 'Streamly', amountCents: 1_899, date: '2026-08-05' }),
        makeTransaction({ id: '3', merchant: 'Streamly', amountCents: 1_899, date: '2026-09-05' }),
      ],
      TODAY,
    );
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({
      merchant: 'Streamly',
      cadence: 'monthly',
      amountCents: 1_899,
      occurrences: 3,
      nextDueOn: '2026-10-05',
    });
  });

  it('ignores a merchant seen only once', () => {
    const payments = detectRecurringPayments(
      [makeTransaction({ merchant: 'Wovenwear', amountCents: 8_800, date: '2026-09-02' })],
      TODAY,
    );
    expect(payments).toHaveLength(0);
  });

  it('ignores irregular gaps', () => {
    const payments = detectRecurringPayments(
      [
        makeTransaction({ id: '1', merchant: 'Corner Fresh', amountCents: 4_000, date: '2026-08-01' }),
        makeTransaction({ id: '2', merchant: 'Corner Fresh', amountCents: 4_000, date: '2026-08-04' }),
        makeTransaction({ id: '3', merchant: 'Corner Fresh', amountCents: 4_000, date: '2026-09-01' }),
      ],
      TODAY,
    );
    expect(payments).toHaveLength(0);
  });

  it('ignores amounts that swing too far apart', () => {
    const payments = detectRecurringPayments(
      [
        makeTransaction({ id: '1', merchant: 'Maple Grocers', amountCents: 2_000, date: '2026-07-05' }),
        makeTransaction({ id: '2', merchant: 'Maple Grocers', amountCents: 9_000, date: '2026-08-05' }),
        makeTransaction({ id: '3', merchant: 'Maple Grocers', amountCents: 9_500, date: '2026-09-05' }),
      ],
      TODAY,
    );
    expect(payments).toHaveLength(0);
  });

  it('never treats income as a recurring bill', () => {
    const payments = detectRecurringPayments(
      [
        makeTransaction({ id: '1', type: 'income', merchant: 'Payroll', amountCents: 190_000, date: '2026-08-05' }),
        makeTransaction({ id: '2', type: 'income', merchant: 'Payroll', amountCents: 190_000, date: '2026-09-05' }),
      ],
      TODAY,
    );
    expect(payments).toHaveLength(0);
  });

  it('normalises cadence into a monthly cost', () => {
    expect(monthlyEquivalent(1_200, 'monthly')).toBe(1_200);
    expect(monthlyEquivalent(1_200, 'yearly')).toBe(100);
    expect(monthlyEquivalent(1_000, 'weekly')).toBe(Math.round((1_000 * 52) / 12));
  });

  it('rolls the next due date forward past today', () => {
    expect(nextDueDate('2026-06-05', 'monthly', TODAY)).toBe('2026-10-05');
  });

  it('returns to the original day after a short month', () => {
    expect(nextDueDate('2026-01-31', 'monthly', '2026-03-01')).toBe('2026-03-31');
  });

  it('totals the yearly cost of every detected bill', () => {
    const payments = detectRecurringPayments(
      [
        makeTransaction({ id: '1', merchant: 'Streamly', amountCents: 1_000, date: '2026-08-05' }),
        makeTransaction({ id: '2', merchant: 'Streamly', amountCents: 1_000, date: '2026-09-05' }),
      ],
      TODAY,
    );
    expect(yearlyBillsTotal(payments)).toBe(12_000);
  });
});

describe('saved bill due dates', () => {
  const due = (nextDueOn: string, cadence: RecurringCadence, today: string) =>
    currentDueDate({ nextDueOn, cadence }, today);

  it('keeps the date through the due day and moves on the day after', () => {
    expect(due('2026-12-01', 'monthly', '2026-11-20')).toBe('2026-12-01');
    expect(due('2026-12-01', 'monthly', '2026-12-01')).toBe('2026-12-01');
    expect(due('2026-12-01', 'monthly', '2026-12-02')).toBe('2027-01-01');
  });

  it('clamps the 31st to short months and then returns to it', () => {
    expect(due('2027-01-31', 'monthly', '2027-02-01')).toBe('2027-02-28');
    expect(due('2027-01-31', 'monthly', '2027-03-01')).toBe('2027-03-31');
    expect(due('2027-01-31', 'monthly', '2027-04-01')).toBe('2027-04-30');
    expect(due('2027-01-31', 'monthly', '2027-05-01')).toBe('2027-05-31');
  });

  it('uses Feb 29 in a leap year', () => {
    expect(due('2028-01-31', 'monthly', '2028-02-01')).toBe('2028-02-29');
    expect(due('2027-12-30', 'monthly', '2028-02-01')).toBe('2028-02-29');
  });

  it('handles every other frequency', () => {
    expect(due('2026-12-01', 'weekly', '2026-12-02')).toBe('2026-12-08');
    expect(due('2026-12-01', 'biweekly', '2026-12-16')).toBe('2026-12-29');
    expect(due('2026-11-30', 'quarterly', '2026-12-01')).toBe('2027-02-28');
    expect(due('2026-11-30', 'quarterly', '2027-03-01')).toBe('2027-05-30');
    expect(due('2028-02-29', 'yearly', '2028-03-01')).toBe('2029-02-28');
    expect(due('2028-02-29', 'yearly', '2031-03-01')).toBe('2032-02-29');
  });

  it('catches up a bill that has been untouched for years', () => {
    expect(due('2020-01-01', 'weekly', '2026-12-23')).toBe('2026-12-23');
  });

  it('keeps the original day when an edit leaves the schedule alone', () => {
    const saved = { nextDueOn: '2027-01-31', cadence: 'monthly' } as const;
    const today = '2027-02-10';
    expect(dueDateToStore(saved, { nextDueOn: '2027-02-28', cadence: 'monthly' }, today)).toBe('2027-01-31');
    expect(dueDateToStore(saved, { nextDueOn: '2027-02-15', cadence: 'monthly' }, today)).toBe('2027-02-15');
    expect(dueDateToStore(saved, { nextDueOn: '2027-02-28', cadence: 'weekly' }, today)).toBe('2027-02-28');
  });
});
