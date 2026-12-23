import { DOCUMENT, isPlatformBrowser } from '@angular/common';
import { DestroyRef, Injectable, PLATFORM_ID, computed, inject, signal } from '@angular/core';
import type {
  Budget,
  Category,
  CategoryGroup,
  Transaction,
  TransactionDraft,
  RecurringPayment,
  RecurringPaymentDraft,
  UserPreferences,
  Wallet,
} from '../models';
import { FirestoreWorkspaceRepository } from '../data/firestore-workspace.repository';
import {
  type Workspace,
  type WorkspaceIdentity,
} from '../data/workspace';
import { DEMO_TODAY } from '../data/demo-seed';
import { CATEGORY_IDS, DEFAULT_CATEGORIES, withMissingSystemCategories } from '../data/taxonomy';
import { createId } from '../util/id.util';
import { toIsoDate, type IsoDate } from '../util/date.util';
import { periodContaining, shiftPeriod } from '../util/budget-period.util';
import { computeBudgetSummary, type BudgetSummary } from '../util/budget-calc.util';
import { currentDueDate, dueDateToStore, monthlyEquivalent } from '../util/recurring.util';
import { computeWalletBalances } from '../util/wallet-balance.util';
import { hasSplits } from '../util/transaction-split.util';
import { walletIdsForImport } from '../plaid/map-plaid-transaction';
import type { StatementRow } from '../util/statement-import.util';

/** How often to check whether the calendar date has changed. */
const DATE_CHECK_MS = 60_000;

export type StoreStatus = 'idle' | 'loading' | 'ready' | 'error' | 'seeding';

/**
 * The single application store.
 *
 * Signals hold in-memory state hydrated from Firestore after authentication.
 * Mutations write to Firestore first (or in parallel with an optimistic local
 * update), never to browser persistent storage.
 */
@Injectable({ providedIn: 'root' })
export class BudgetStore {
  private readonly repository = inject(FirestoreWorkspaceRepository);

  private readonly workspaceSignal = signal<Workspace | null>(null);
  private readonly statusSignal = signal<StoreStatus>('idle');
  private readonly errorSignal = signal<string | null>(null);
  private readonly periodOffsetSignal = signal(0);
  private readonly systemDateSignal = signal<IsoDate>(toIsoDate(new Date()));
  private stopListening: (() => void) | null = null;
  private activeUid: string | null = null;
  private stuckDemoModeCleared = false;

  constructor() {
    this.trackSystemDate();
  }

  readonly workspace = this.workspaceSignal.asReadonly();
  readonly status = this.statusSignal.asReadonly();
  readonly error = this.errorSignal.asReadonly();
  readonly ready = computed(() => this.statusSignal() === 'ready' && this.workspaceSignal() !== null);

  readonly preferences = computed<UserPreferences | null>(
    () => this.workspaceSignal()?.preferences ?? null,
  );
  readonly categories = computed<readonly Category[]>(() => this.workspaceSignal()?.categories ?? []);
  readonly groups = computed<readonly CategoryGroup[]>(() =>
    [...(this.workspaceSignal()?.groups ?? [])].sort((a, b) => a.order - b.order),
  );
  readonly wallets = computed<readonly Wallet[]>(() => this.workspaceSignal()?.wallets ?? []);
  readonly budgets = computed<readonly Budget[]>(() => this.workspaceSignal()?.budgets ?? []);
  readonly transactions = computed<readonly Transaction[]>(
    () => this.workspaceSignal()?.transactions ?? [],
  );
  readonly connections = computed(() => this.workspaceSignal()?.connections ?? []);
  readonly linkedAccounts = computed(() => this.workspaceSignal()?.linkedAccounts ?? []);
  readonly onboardingCompleted = computed(() => this.workspaceSignal()?.onboardingCompleted ?? false);
  /**
   * Demo mode only applies while this account is still on the demo dataset.
   * Resetting to real data clears it, even if an older profile left the preference on.
   */
  readonly demoMode = computed(() => {
    const ws = this.workspaceSignal();
    return !!ws && ws.dataMode === 'demo' && ws.preferences.demoMode;
  });
  readonly dataMode = computed(() => this.workspaceSignal()?.dataMode ?? null);

  readonly categoriesById = computed(() => new Map(this.categories().map((c) => [c.id, c])));
  readonly groupsById = computed(() => new Map(this.groups().map((g) => [g.id, g])));
  readonly walletsById = computed(() => new Map(this.wallets().map((w) => [w.id, w])));

  /**
   * Demo mode pins "today" so seeded data always tells the same story.
   * Outside demo mode the real calendar date is used.
   */
  readonly today = computed<IsoDate>(() =>
    this.demoMode() ? DEMO_TODAY : this.systemDateSignal(),
  );

  readonly activeBudget = computed<Budget | null>(() => {
    const ws = this.workspaceSignal();
    if (!ws) return null;
    return ws.budgets.find((b) => b.id === ws.activeBudgetId) ?? ws.budgets[0] ?? null;
  });

  readonly hasBudget = computed(() => this.activeBudget() !== null);

  readonly periodOffset = this.periodOffsetSignal.asReadonly();

  readonly activePeriod = computed(() => {
    const budget = this.activeBudget();
    if (!budget) return null;
    const base = periodContaining(budget, this.today());
    const offset = this.periodOffsetSignal();
    return offset === 0 ? base : shiftPeriod(budget, base, offset);
  });

  /** Transactions inside the currently selected budget period, newest first. */
  readonly periodTransactions = computed<readonly Transaction[]>(() => {
    const period = this.activePeriod();
    if (!period) return [];
    return this.transactions().filter((t) => t.date >= period.start && t.date < period.end);
  });

  readonly summary = computed<BudgetSummary | null>(() => {
    const budget = this.activeBudget();
    const period = this.activePeriod();
    if (!budget || !period) return null;
    return computeBudgetSummary({
      budget,
      period,
      transactions: this.transactions(),
      categories: this.categories(),
      groups: this.groups(),
      wallets: this.wallets(),
      today: this.today(),
    });
  });

  /** Bills with `nextDueOn` rolled forward to the current occurrence. */
  readonly recurringPayments = computed<readonly RecurringPayment[]>(() => {
    const today = this.today();
    return (this.workspaceSignal()?.recurringPayments ?? []).map((payment) => ({
      ...payment,
      nextDueOn: currentDueDate(payment, today),
    }));
  });

  readonly needsReviewCount = computed(
    () => this.transactions().filter((t) => t.needsReview).length,
  );

  /** Displayed balance: the anchor from the current balance the user set, plus later movements. */
  readonly walletBalances = computed<ReadonlyMap<string, number>>(() =>
    computeWalletBalances(this.wallets(), this.transactions()),
  );

  // ---------------------------------------------------------------- lifecycle

  /** Loads and listens to the Firestore workspace for a uid. */
  async loadFor(identity: WorkspaceIdentity): Promise<Workspace | null> {
    this.errorSignal.set(null);
    this.statusSignal.set('loading');
    this.teardownListener();
    this.stuckDemoModeCleared = false;
    this.activeUid = identity.uid;

    try {
      const stored = await this.repository.load(identity.uid);
      if (stored) {
        const withTaxonomy = this.applySystemTaxonomy(stored);
        this.workspaceSignal.set({
          ...withTaxonomy,
          displayName: identity.displayName || withTaxonomy.displayName,
          email: identity.email || withTaxonomy.email,
        });
      } else {
        this.workspaceSignal.set(null);
      }
      this.statusSignal.set('ready');
      this.startListener(identity);
      return stored;
    } catch (error) {
      this.statusSignal.set('error');
      this.errorSignal.set(friendlyStoreError(error));
      this.workspaceSignal.set(null);
      throw error;
    }
  }

  unload(): void {
    this.teardownListener();
    this.stuckDemoModeCleared = false;
    this.activeUid = null;
    this.workspaceSignal.set(null);
    this.statusSignal.set('idle');
    this.errorSignal.set(null);
    this.periodOffsetSignal.set(0);
  }

  async retryLoad(identity: WorkspaceIdentity): Promise<void> {
    await this.loadFor(identity);
  }

  /** Creates and stores a fresh workspace. Used by onboarding. */
  async initialise(identity: WorkspaceIdentity, mode: 'demo' | 'manual'): Promise<void> {
    this.errorSignal.set(null);
    this.statusSignal.set('seeding');
    this.teardownListener();
    this.activeUid = identity.uid;
    try {
      const workspace = await this.repository.seed(identity, mode, { force: false });
      this.workspaceSignal.set(workspace);
      this.statusSignal.set('ready');
      this.startListener(identity);
    } catch (error) {
      this.statusSignal.set('error');
      this.errorSignal.set(friendlyStoreError(error));
      throw error;
    }
  }

  /** Restores the seeded demo dataset for the current user only. */
  async resetToDemo(): Promise<void> {
    const ws = this.workspaceSignal();
    if (!ws) return;
    const identity = { uid: ws.uid, displayName: ws.displayName, email: ws.email };
    this.errorSignal.set(null);
    this.statusSignal.set('seeding');
    this.periodOffsetSignal.set(0);
    try {
      const workspace = await this.repository.seed(identity, 'demo', { force: true });
      this.workspaceSignal.set(workspace);
      this.statusSignal.set('ready');
      this.startListener(identity);
    } catch (error) {
      this.statusSignal.set('error');
      this.errorSignal.set(friendlyStoreError(error));
      throw error;
    }
  }

  /** Clears all app data for the current user but keeps the account. */
  async resetToEmpty(): Promise<void> {
    const ws = this.workspaceSignal();
    if (!ws) return;
    const identity = { uid: ws.uid, displayName: ws.displayName, email: ws.email };
    this.errorSignal.set(null);
    this.statusSignal.set('seeding');
    this.periodOffsetSignal.set(0);
    try {
      const workspace = await this.repository.seed(identity, 'manual', { force: true });
      this.workspaceSignal.set(workspace);
      this.statusSignal.set('ready');
      this.startListener(identity);
    } catch (error) {
      this.statusSignal.set('error');
      this.errorSignal.set(friendlyStoreError(error));
      throw error;
    }
  }

  // ---------------------------------------------------------------- mutations

  private patch(mutate: (workspace: Workspace) => Workspace): void {
    const current = this.workspaceSignal();
    if (!current) return;
    this.workspaceSignal.set(mutate(current));
  }

  setPeriodOffset(offset: number): void {
    this.periodOffsetSignal.set(offset);
  }

  stepPeriod(delta: number): void {
    this.periodOffsetSignal.update((v) => v + delta);
  }

  addTransaction(draft: TransactionDraft): Transaction {
    const now = new Date().toISOString();
    const { splits: draftSplits, ...rest } = draft;
    const transaction: Transaction = {
      ...rest,
      id: createId('tx'),
      currency: 'CAD',
      recurrence: 'none',
      needsReview: false,
      linkedAccountId: null,
      createdAt: now,
      updatedAt: now,
      ...(draftSplits && draftSplits.length >= 2 ? { splits: draftSplits } : {}),
    };
    this.patch((ws) => ({ ...ws, transactions: [transaction, ...ws.transactions] }));
    if (this.activeUid) {
      void this.persist(() =>
        this.repository.upsertTransaction(this.activeUid as string, transaction),
      );
    }
    return transaction;
  }

  updateTransaction(id: string, draft: TransactionDraft): void {
    const now = new Date().toISOString();
    let updated: Transaction | null = null;
    this.patch((ws) => ({
      ...ws,
      transactions: ws.transactions.map((t) => {
        if (t.id !== id) return t;
        const { splits: draftSplits, ...rest } = draft;
        updated = {
          ...t,
          ...rest,
          needsReview: false,
          updatedAt: now,
          ...(draftSplits && draftSplits.length >= 2
            ? { splits: draftSplits }
            : { splits: undefined }),
        };
        return updated;
      }),
    }));
    if (updated && this.activeUid) {
      const tx = updated;
      void this.persist(() => this.repository.upsertTransaction(this.activeUid as string, tx));
    }
  }

  /** Clears review on every imported row still waiting, without changing its category. */
  acceptAllInReview(): void {
    const now = new Date().toISOString();
    const accepted: Transaction[] = [];
    this.patch((ws) => ({
      ...ws,
      transactions: ws.transactions.map((transaction) => {
        if (!transaction.needsReview) return transaction;
        const next = { ...transaction, needsReview: false, updatedAt: now };
        accepted.push(next);
        return next;
      }),
    }));
    if (accepted.length === 0 || !this.activeUid) return;
    const uid = this.activeUid;
    void this.persist(() => this.repository.upsertTransactions(uid, accepted));
  }

  /**
   * Gives several transactions one category and clears their review flag.
   * Returns them as they were before, so the change can be undone.
   */
  setCategoryFor(ids: readonly string[], categoryId: string): Transaction[] {
    const now = new Date().toISOString();
    const targets = new Set(ids);
    const previous: Transaction[] = [];
    const updated: Transaction[] = [];
    this.patch((ws) => ({
      ...ws,
      transactions: ws.transactions.map((transaction) => {
        if (!targets.has(transaction.id)) return transaction;
        const next = { ...transaction, categoryId, needsReview: false, updatedAt: now };
        previous.push(transaction);
        updated.push(next);
        return next;
      }),
    }));
    if (updated.length > 0 && this.activeUid) {
      const uid = this.activeUid;
      void this.persist(() => this.repository.upsertTransactions(uid, updated));
    }
    return previous;
  }

  /** Puts transactions back to saved copies, such as the ones setCategoryFor returned. */
  revertTransactions(saved: readonly Transaction[]): void {
    const byId = new Map(saved.map((transaction) => [transaction.id, transaction]));
    this.patch((ws) => ({
      ...ws,
      transactions: ws.transactions.map((transaction) => byId.get(transaction.id) ?? transaction),
    }));
    if (saved.length > 0 && this.activeUid) {
      const uid = this.activeUid;
      void this.persist(() => this.repository.upsertTransactions(uid, saved));
    }
  }

  deleteTransaction(id: string): void {
    this.patch((ws) => ({ ...ws, transactions: ws.transactions.filter((t) => t.id !== id) }));
    if (this.activeUid) {
      void this.persist(() => this.repository.removeTransaction(this.activeUid as string, id));
    }
  }

  /** Keeps "today" correct when the app stays open, or is resumed, past midnight. */
  private trackSystemDate(): void {
    if (!isPlatformBrowser(inject(PLATFORM_ID))) return;
    const document = inject(DOCUMENT);
    const refresh = () => this.systemDateSignal.set(toIsoDate(new Date()));
    const timer = setInterval(refresh, DATE_CHECK_MS);
    document.addEventListener('visibilitychange', refresh);
    inject(DestroyRef).onDestroy(() => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    });
  }

  addRecurringPayment(draft: RecurringPaymentDraft): RecurringPayment {
    const now = new Date().toISOString();
    const payment: RecurringPayment = {
      ...draft,
      id: createId('bill'),
      monthlyCents: monthlyEquivalent(draft.amountCents, draft.cadence),
      createdAt: now,
      updatedAt: now,
    };
    this.patch((ws) => ({ ...ws, recurringPayments: [...ws.recurringPayments, payment] }));
    if (this.activeUid) {
      void this.persist(() =>
        this.repository.upsertRecurringPayment(this.activeUid as string, payment),
      );
    }
    return payment;
  }

  updateRecurringPayment(id: string, draft: RecurringPaymentDraft): void {
    let updated: RecurringPayment | null = null;
    this.patch((ws) => ({
      ...ws,
      recurringPayments: ws.recurringPayments.map((payment) => {
        if (payment.id !== id) return payment;
        updated = {
          ...payment,
          ...draft,
          nextDueOn: dueDateToStore(payment, draft, this.today()),
          monthlyCents: monthlyEquivalent(draft.amountCents, draft.cadence),
          updatedAt: new Date().toISOString(),
        };
        return updated;
      }),
    }));
    if (updated && this.activeUid) {
      const payment = updated;
      void this.persist(() =>
        this.repository.upsertRecurringPayment(this.activeUid as string, payment),
      );
    }
  }

  deleteRecurringPayment(id: string): void {
    this.patch((ws) => ({
      ...ws,
      recurringPayments: ws.recurringPayments.filter((payment) => payment.id !== id),
    }));
    if (this.activeUid) {
      void this.persist(() =>
        this.repository.removeRecurringPayment(this.activeUid as string, id),
      );
    }
  }

  /** Puts a deleted transaction back exactly as it was, in its original position. */
  restoreTransaction(transaction: Transaction, index = 0): void {
    this.patch((ws) => {
      if (ws.transactions.some((t) => t.id === transaction.id)) return ws;
      const transactions = [...ws.transactions];
      transactions.splice(Math.min(index, transactions.length), 0, transaction);
      return { ...ws, transactions };
    });
    if (this.activeUid) {
      void this.persist(() =>
        this.repository.upsertTransaction(this.activeUid as string, transaction),
      );
    }
  }

  transactionById(id: string): Transaction | undefined {
    return this.transactions().find((t) => t.id === id);
  }

  async fetchTransaction(id: string): Promise<Transaction | null> {
    const local = this.transactionById(id);
    if (local) return local;
    if (!this.activeUid) return null;
    return this.repository.getTransaction(this.activeUid, id);
  }

  upsertGroup(group: CategoryGroup): void {
    this.patch((ws) => {
      const exists = ws.groups.some((g) => g.id === group.id);
      return {
        ...ws,
        groups: exists ? ws.groups.map((g) => (g.id === group.id ? group : g)) : [...ws.groups, group],
      };
    });
    if (this.activeUid) {
      void this.persist(() => this.repository.upsertCategoryGroup(this.activeUid as string, group));
    }
  }

  /**
   * Removes a group and moves every category that used it onto `replacementId`.
   * Callers must keep at least one group.
   */
  deleteGroup(id: string, replacementId: string): void {
    let moved: Category[] = [];
    this.patch((ws) => {
      moved = ws.categories
        .filter((c) => c.groupId === id)
        .map((c) => ({ ...c, groupId: replacementId }));
      const movedIds = new Set(moved.map((c) => c.id));
      return {
        ...ws,
        groups: ws.groups.filter((g) => g.id !== id),
        categories: ws.categories.map((c) => (movedIds.has(c.id) ? { ...c, groupId: replacementId } : c)),
      };
    });
    if (!this.activeUid) return;
    const uid = this.activeUid;
    void this.persist(async () => {
      await this.repository.removeCategoryGroup(uid, id);
      for (const category of moved) {
        await this.repository.upsertCategory(uid, category);
      }
    });
  }

  upsertCategory(category: Category): void {
    this.patch((ws) => {
      const exists = ws.categories.some((c) => c.id === category.id);
      return {
        ...ws,
        categories: exists
          ? ws.categories.map((c) => (c.id === category.id ? category : c))
          : [...ws.categories, category],
      };
    });
    if (this.activeUid) {
      void this.persist(() => this.repository.upsertCategory(this.activeUid as string, category));
    }
  }

  deleteCategory(id: string, replacementId: string): void {
    let touched: Transaction[] = [];
    this.patch((ws) => {
      const nextTransactions = ws.transactions.map((t) => {
        let next = t;
        if (t.categoryId === id) next = { ...next, categoryId: replacementId };
        if (hasSplits(next) && next.splits?.some((s) => s.categoryId === id)) {
          next = {
            ...next,
            splits: next.splits!.map((s) =>
              s.categoryId === id ? { ...s, categoryId: replacementId } : s,
            ),
          };
        }
        return next;
      });
      touched = nextTransactions.filter((t, index) => t !== ws.transactions[index]);
      return {
        ...ws,
        categories: ws.categories.filter((c) => c.id !== id),
        transactions: nextTransactions,
        budgets: ws.budgets.map((b) => ({
          ...b,
          plans: b.plans.filter((p) => p.categoryId !== id),
        })),
      };
    });
    if (!this.activeUid) return;
    const uid = this.activeUid;
    void this.persist(async () => {
      await this.repository.removeCategory(uid, id);
      for (const tx of touched) {
        await this.repository.upsertTransaction(uid, tx);
      }
      const budgets = this.workspaceSignal()?.budgets ?? [];
      for (const budget of budgets) {
        await this.repository.upsertBudget(uid, budget);
      }
    });
  }

  /**
   * Adds statement rows to a wallet as transactions waiting for review, with
   * the Unknown category. With `keepBalance`, the wallet's anchor moves so the
   * balance it shows today stays the same, because a statement covers money
   * that already left. Returns what is needed to undo the import.
   */
  importStatementRows(
    rows: readonly StatementRow[],
    walletId: string,
    keepBalance: boolean,
  ): { readonly transactionIds: readonly string[]; readonly previousWallet: Wallet | null } {
    const now = new Date().toISOString();
    const transactions: Transaction[] = rows.map((row) => {
      const type = row.direction === 'charge' ? 'expense' : 'income';
      return {
        id: createId('tx'),
        type,
        amountCents: row.amountCents,
        currency: 'CAD',
        date: row.date,
        categoryId: CATEGORY_IDS.unknown,
        merchant: row.description,
        ...walletIdsForImport(type, walletId),
        excludedFromBudget: false,
        recurrence: 'none',
        needsReview: true,
        linkedAccountId: null,
        createdAt: now,
        updatedAt: now,
      };
    });
    this.patch((ws) => ({ ...ws, transactions: [...transactions, ...ws.transactions] }));
    if (this.activeUid) {
      const uid = this.activeUid;
      void this.persist(() => this.repository.upsertTransactions(uid, transactions));
    }

    const wallet = this.wallets().find((w) => w.id === walletId) ?? null;
    if (keepBalance && wallet) {
      const net = transactions.reduce(
        (sum, tx) => sum + (tx.type === 'income' ? tx.amountCents : -tx.amountCents),
        0,
      );
      this.upsertWallet({ ...wallet, openingBalanceCents: wallet.openingBalanceCents - net });
    }
    return {
      transactionIds: transactions.map((tx) => tx.id),
      previousWallet: keepBalance ? wallet : null,
    };
  }

  /** Reverses importStatementRows. */
  undoStatementImport(result: {
    readonly transactionIds: readonly string[];
    readonly previousWallet: Wallet | null;
  }): void {
    const ids = new Set(result.transactionIds);
    this.patch((ws) => ({ ...ws, transactions: ws.transactions.filter((t) => !ids.has(t.id)) }));
    if (this.activeUid) {
      const uid = this.activeUid;
      void this.persist(() => this.repository.removeTransactions(uid, result.transactionIds));
    }
    if (result.previousWallet) this.upsertWallet(result.previousWallet);
  }

  upsertWallet(wallet: Wallet): void {
    this.patch((ws) => {
      const exists = ws.wallets.some((w) => w.id === wallet.id);
      return {
        ...ws,
        wallets: exists
          ? ws.wallets.map((w) => (w.id === wallet.id ? wallet : w))
          : [...ws.wallets, wallet],
      };
    });
    if (this.activeUid) {
      void this.persist(() => this.repository.upsertWallet(this.activeUid as string, wallet));
    }
  }

  deleteWallet(id: string): void {
    let touched: Transaction[] = [];
    this.patch((ws) => {
      touched = ws.transactions.filter(
        (t) => t.fromWalletId === id || t.toWalletId === id,
      );
      return {
        ...ws,
        wallets: ws.wallets.filter((w) => w.id !== id),
        transactions: ws.transactions.map((t) => ({
          ...t,
          fromWalletId: t.fromWalletId === id ? null : t.fromWalletId,
          toWalletId: t.toWalletId === id ? null : t.toWalletId,
        })),
      };
    });
    if (!this.activeUid) return;
    const uid = this.activeUid;
    void this.persist(async () => {
      await this.repository.removeWallet(uid, id);
      for (const tx of touched) {
        await this.repository.upsertTransaction(uid, {
          ...tx,
          fromWalletId: tx.fromWalletId === id ? null : tx.fromWalletId,
          toWalletId: tx.toWalletId === id ? null : tx.toWalletId,
        });
      }
    });
  }

  saveBudget(budget: Budget): void {
    this.patch((ws) => {
      const exists = ws.budgets.some((b) => b.id === budget.id);
      return {
        ...ws,
        budgets: exists
          ? ws.budgets.map((b) => (b.id === budget.id ? budget : b))
          : [...ws.budgets, budget],
        activeBudgetId: ws.activeBudgetId ?? budget.id,
      };
    });
    if (!this.activeUid) return;
    const uid = this.activeUid;
    const activeBudgetId = this.workspaceSignal()?.activeBudgetId ?? budget.id;
    void this.persist(async () => {
      await this.repository.upsertBudget(uid, budget);
      await this.repository.updateProfile(uid, { activeBudgetId });
    });
  }

  deleteBudget(id: string): void {
    let nextActive: string | null = null;
    this.patch((ws) => {
      const budgets = ws.budgets.filter((b) => b.id !== id);
      nextActive = ws.activeBudgetId === id ? (budgets[0]?.id ?? null) : ws.activeBudgetId;
      return {
        ...ws,
        budgets,
        activeBudgetId: nextActive,
      };
    });
    this.periodOffsetSignal.set(0);
    if (!this.activeUid) return;
    const uid = this.activeUid;
    void this.persist(async () => {
      await this.repository.removeBudget(uid, id);
      await this.repository.updateProfile(uid, { activeBudgetId: nextActive });
    });
  }

  setActiveBudget(id: string): void {
    this.periodOffsetSignal.set(0);
    this.patch((ws) => ({ ...ws, activeBudgetId: id }));
    if (this.activeUid) {
      void this.persist(() =>
        this.repository.updateProfile(this.activeUid as string, { activeBudgetId: id }),
      );
    }
  }

  updatePreferences(patch: Partial<UserPreferences>): void {
    let next: UserPreferences | null = null;
    this.patch((ws) => {
      next = { ...ws.preferences, ...patch };
      return { ...ws, preferences: next };
    });
    if (next && this.activeUid) {
      const preferences = next;
      void this.persist(() =>
        this.repository.updateProfile(this.activeUid as string, { preferences }),
      );
    }
  }

  setDemoMode(enabled: boolean): void {
    const ws = this.workspaceSignal();
    if (!ws || (enabled && ws.dataMode !== 'demo')) return;
    this.updatePreferences({ demoMode: enabled });
  }

  completeOnboarding(): void {
    this.patch((ws) => ({ ...ws, onboardingCompleted: true }));
    if (this.activeUid) {
      void this.persist(() =>
        this.repository.updateProfile(this.activeUid as string, { onboardingCompleted: true }),
      );
    }
  }

  assignLinkedAccountWallet(accountId: string, walletId: string | null): void {
    const current = this.workspaceSignal();
    if (!current || !this.activeUid) return;
    if (walletId && !current.wallets.some((wallet) => wallet.id === walletId && !wallet.archived)) {
      return;
    }
    const account = current.linkedAccounts.find((item) => item.id === accountId);
    if (!account || account.walletId === walletId) return;
    const updatedAt = new Date().toISOString();
    this.patch((ws) => ({
      ...ws,
      linkedAccounts: ws.linkedAccounts.map((item) =>
        item.id === accountId ? { ...item, walletId } : item,
      ),
      transactions: ws.transactions.map((tx) => {
        if (tx.linkedAccountId !== accountId) return tx;
        if (tx.type !== 'expense' && tx.type !== 'income') return tx;
        return { ...tx, ...walletIdsForImport(tx.type, walletId), updatedAt };
      }),
    }));
    const uid = this.activeUid;
    void this.persist(() => this.repository.setLinkedAccountWallet(uid, accountId, walletId));
  }

  setConnections(connections: Workspace['connections']): void {
    this.patch((ws) => ({ ...ws, connections }));
    if (this.activeUid) {
      const linked = this.workspaceSignal()?.linkedAccounts ?? [];
      void this.persist(() =>
        this.repository.setConnections(this.activeUid as string, connections, linked),
      );
    }
  }

  // ---------------------------------------------------------------- private

  private startListener(identity: WorkspaceIdentity): void {
    this.teardownListener();
    this.stopListening = this.repository.listen(
      identity.uid,
      (workspace) => {
        if (this.activeUid !== identity.uid) return;
        if (workspace) {
          const withTaxonomy = this.applySystemTaxonomy(workspace);
          this.workspaceSignal.set({
            ...withTaxonomy,
            displayName: identity.displayName || withTaxonomy.displayName,
            email: identity.email || withTaxonomy.email,
          });
          this.clearStuckDemoMode(withTaxonomy);
          if (this.statusSignal() === 'loading' || this.statusSignal() === 'seeding') {
            this.statusSignal.set('ready');
          }
        } else if (this.statusSignal() !== 'seeding') {
          this.workspaceSignal.set(null);
        }
      },
      (error) => {
        this.errorSignal.set(friendlyStoreError(error));
        this.statusSignal.set('error');
      },
    );
  }

  /** Ensures new system categories exist locally and in Firestore for older workspaces. */
  private applySystemTaxonomy(workspace: Workspace): Workspace {
    const merged = withMissingSystemCategories(workspace.categories);
    if (merged.length === workspace.categories.length) return workspace;
    const present = new Set(workspace.categories.map((c) => c.id));
    const missing = DEFAULT_CATEGORIES.filter((c) => c.system && !present.has(c.id));
    if (this.activeUid) {
      const uid = this.activeUid;
      void this.persist(async () => {
        for (const category of missing) {
          await this.repository.upsertCategory(uid, category);
        }
      });
    }
    return { ...workspace, categories: merged };
  }

  /**
   * Choosing demo data used to leave `preferences.demoMode` on after a reset.
   * A manual workspace drops that flag once, so the calendar and banner follow real data.
   */
  private clearStuckDemoMode(workspace: Workspace): void {
    if (workspace.dataMode === 'demo') {
      this.stuckDemoModeCleared = false;
      return;
    }
    if (!workspace.preferences.demoMode || this.stuckDemoModeCleared) return;
    this.stuckDemoModeCleared = true;
    this.updatePreferences({ demoMode: false });
  }

  private teardownListener(): void {
    this.stopListening?.();
    this.stopListening = null;
    this.repository.stopListening();
  }

  private async persist(action: () => Promise<void>): Promise<void> {
    try {
      await action();
    } catch (error) {
      this.errorSignal.set(friendlyStoreError(error));
      // Keep the optimistic local state visible; the user can retry or refresh.
    }
  }
}

function friendlyStoreError(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return 'Something went wrong talking to Firestore. Check your connection and try again.';
}
