import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { BudgetStore } from '../../core/state/budget-store';
import { budgetLeftHeadline } from '../../core/util/budget-calc.util';
import { MoneyFormat } from './money.service';
import { OutsideBudgetLink } from './outside-budget-link';

/** How much of the plan is left for the period on screen, linking to the budget. */
@Component({
  selector: 'app-budget-left-card',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, OutsideBudgetLink],
  host: { class: 'block' },
  template: `
    @if (store.summary(); as s) {
      <section class="rounded-[1.5rem] bg-raised p-5">
        <a routerLink="/budget" class="block">
          <h2 class="text-[0.72rem] font-semibold tracking-[0.16em] text-ink-muted uppercase">
            {{ headline()?.label }}
          </h2>
          <p
            class="mt-1 text-[2.4rem] leading-none font-bold [overflow-wrap:anywhere]"
            [style.color]="headline()?.over ? 'var(--color-negative)' : 'var(--color-ink)'"
          >
            {{ money.headline(headline()?.amountCents ?? 0) }}
          </p>
          <div class="mt-3 h-2 overflow-hidden rounded-full bg-sunken" aria-hidden="true">
            <div
              class="h-full rounded-full"
              [style.width.%]="usedPercent()"
              [style.background]="headline()?.over ? 'var(--color-negative)' : 'var(--color-accent)'"
            ></div>
          </div>
          <p class="mt-2 text-[0.85rem] text-ink-muted">
            {{ money.summary(s.spentOnPlannedCents) }} of
            {{ money.summary(s.plannedExpenseCents) }} budgeted
          </p>
        </a>
        <app-outside-budget-link />
      </section>
    }
  `,
})
export class BudgetLeftCard {
  protected readonly store = inject(BudgetStore);
  protected readonly money = inject(MoneyFormat);

  protected readonly headline = computed(() => {
    const summary = this.store.summary();
    const budget = this.store.activeBudget();
    return summary && budget ? budgetLeftHeadline(budget, summary) : null;
  });

  protected readonly usedPercent = computed(() => {
    const s = this.store.summary();
    if (!s || s.plannedExpenseCents <= 0) return 0;
    return Math.min(100, Math.round((s.spentOnPlannedCents / s.plannedExpenseCents) * 100));
  });
}
