import type { Cents } from './money.model';

export type RecurringCadence = 'weekly' | 'biweekly' | 'monthly' | 'quarterly' | 'yearly';

export interface RecurringPayment {
  readonly id: string;
  readonly merchant: string;
  readonly categoryId: string;
  /** Typical amount of one occurrence. */
  readonly amountCents: Cents;
  readonly cadence: RecurringCadence;
  /** Normalised monthly cost, used for the yearly total. */
  readonly monthlyCents: Cents;
  /**
   * Stored as the date the user picked, which anchors the schedule. BudgetStore
   * exposes it rolled forward to the current occurrence.
   */
  readonly nextDueOn: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Legacy detection metadata; manual bills do not populate these fields. */
  readonly lastChargedOn?: string;
  readonly occurrences?: number;
  readonly transactionIds?: readonly string[];
}

export type RecurringPaymentDraft = Pick<
  RecurringPayment,
  'merchant' | 'categoryId' | 'amountCents' | 'cadence' | 'nextDueOn'
>;
