import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { BudgetStore } from '../../core/state/budget-store';
import { MoneyFormat } from '../../shared/ui/money.service';
import { PeriodSelector } from '../../shared/ui/period-selector';
import { RemainingArc, type RemainingArcSegment } from '../../shared/charts/remaining-arc';
import { ProgressRing } from '../../shared/charts/progress-ring';
import { CategoryMark } from '../../shared/ui/category-mark';
import { OutsideBudgetLink } from '../../shared/ui/outside-budget-link';
import {
  budgetLeftHeadline,
  planDisplayState,
  type CategoryStatus,
} from '../../core/util/budget-calc.util';
import type { IconName } from '../../shared/ui/icon-set';

/** Small groups are merged past this, so their labels do not overlap. */
const MAX_RENDERED_SEGMENTS = 4;

interface AmountStatus {
  readonly plannedCents: number;
  readonly spentCents: number;
}

/** Remaining tab: how much of each plan is still available in this period. */
@Component({
  selector: 'app-budget-remaining-tab',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PeriodSelector, RemainingArc, ProgressRing, CategoryMark, OutsideBudgetLink],
  host: { class: 'flex flex-col gap-4 pt-1' },
  template: `
    @if (summary(); as s) {
      <section class="overflow-visible rounded-[1.5rem] bg-raised px-2 py-4 sm:px-4">
        <app-remaining-arc
          [segments]="segments()"
          [remainingCents]="Math.max(0, s.leftToSpendCents)"
          [size]="320"
          [thickness]="18"
          [ariaLabel]="'Budget used, by group'"
        >
          @if (focus(); as f) {
            <app-category-mark [icon]="f.icon" [color]="f.color" [size]="52" [solid]="true" />
          }
          <span
            class="mt-2 text-[2rem] leading-none font-bold"
            [style.color]="headline()?.over ? 'var(--color-negative)' : 'var(--color-ink)'"
          >
            {{ money.summary(headline()?.amountCents ?? 0) }}
          </span>
          <span class="mt-1 max-w-[8.5rem] text-[0.72rem] leading-snug text-ink-muted">
            {{ headline()?.label }}
          </span>
        </app-remaining-arc>
        <div class="px-3">
          <p class="text-center text-[0.85rem] text-ink-muted">
            {{ money.summary(s.spentOnPlannedCents) }} of
            {{ money.summary(s.plannedExpenseCents) }} budgeted
          </p>
          <app-outside-budget-link />
        </div>
      </section>

      <app-period-selector [label]="s.period.label" (step)="store.stepPeriod($event)" />

      @for (group of groups(); track group.groupId) {
        <section class="rounded-[1.5rem] bg-raised p-5">
          <div class="flex items-baseline justify-between gap-3">
            <h2 class="text-[1.2rem] font-semibold text-ink">{{ group.name }}</h2>
            <p
              class="text-[1rem] font-semibold"
              [style.color]="stateColor(group)"
            >
              {{ money.planStatus(group, 'On budget') }}
            </p>
          </div>

          <ul class="mt-4 grid grid-cols-3 gap-x-3 gap-y-6 border-t border-line pt-5">
            @for (item of group.items; track item.categoryId) {
              <li class="flex flex-col items-center text-center">
                <app-progress-ring
                  [icon]="item.icon"
                  [progress]="item.progress"
                  [color]="item.color"
                  [over]="isOver(item)"
                  [size]="80"
                />
                <span class="mt-2 text-[0.66rem] tracking-wider text-ink-muted uppercase">
                  {{ item.name }}
                </span>
                <span
                  class="mt-0.5 text-[0.9rem] font-semibold"
                  [style.color]="stateColor(item)"
                >
                  {{ money.planStatus(item) }}
                </span>
              </li>
            }
          </ul>
        </section>
      }

      @for (section of inflows(); track section.title) {
        <section class="rounded-[1.5rem] bg-raised p-5">
          <h2 class="text-[1.2rem] font-semibold text-ink">{{ section.title }}</h2>
          <ul class="mt-4 flex flex-col gap-3 border-t border-line pt-4">
            @for (item of section.items; track item.categoryId) {
              <li class="flex items-center gap-3">
                <app-category-mark [icon]="item.icon" [color]="item.color" [size]="40" />
                <span class="min-w-0 flex-1 truncate text-[1rem] text-ink">{{ item.name }}</span>
                <span class="shrink-0 text-right text-[0.9rem] text-ink-muted">
                  <span class="font-semibold text-ink">{{ money.summary(item.spentCents) }}</span>
                  {{ section.verb }} of {{ money.summary(item.plannedCents) }}
                </span>
              </li>
            }
          </ul>
        </section>
      }
    } @else {
      <p class="py-16 text-center text-[0.98rem] text-ink-muted">No budget selected.</p>
    }
  `,
})
export class BudgetRemainingTab {
  protected readonly store = inject(BudgetStore);
  protected readonly money = inject(MoneyFormat);
  protected readonly Math = Math;

  protected readonly summary = this.store.summary;
  protected readonly headline = computed(() => {
    const summary = this.summary();
    const budget = this.store.activeBudget();
    return summary && budget ? budgetLeftHeadline(budget, summary) : null;
  });

  protected readonly segments = computed<RemainingArcSegment[]>(() => {
    const s = this.summary();
    if (!s) return [];
    const list: RemainingArcSegment[] = s.groups
      .filter((g) => g.spentCents > 0)
      .map((g) => ({
        id: g.groupId,
        label: g.name,
        value: g.spentCents,
        amountLabel: this.money.summary(g.spentCents),
      }));
    list.sort((a, b) => b.value - a.value);
    if (list.length <= MAX_RENDERED_SEGMENTS) return list;

    const head = list.slice(0, MAX_RENDERED_SEGMENTS - 1);
    const rest = list.slice(MAX_RENDERED_SEGMENTS - 1);
    const otherValue = rest.reduce((sum, segment) => sum + segment.value, 0);
    return [
      ...head,
      {
        id: '__other__',
        label: 'Other groups',
        value: otherValue,
        amountLabel: this.money.summary(otherValue),
      },
    ];
  });

  /** Centre mark: icon from the largest spending group. */
  protected readonly focus = computed(() => {
    const top = this.segments()[0];
    if (!top) return null;
    const group = this.summary()?.groups.find((g) => g.groupId === top.id);
    const firstCategoryId = group?.categories[0]?.categoryId;
    const category = firstCategoryId
      ? this.store.categoriesById().get(firstCategoryId)
      : undefined;
    return {
      icon: (category?.icon ?? 'box') as IconName,
      color: category?.color ?? group?.color ?? 'var(--color-cat-misc)',
    };
  });

  protected readonly groups = computed(() =>
    (this.summary()?.groups ?? []).map((group) => ({
      ...group,
      items: group.categories.map((c) => this.withCategory(c)),
    })),
  );

  /** Income and savings are goals to reach, so they never read as "left" or "over". */
  protected readonly inflows = computed(() => {
    const s = this.summary();
    if (!s) return [];
    return [
      { title: 'Income', verb: 'received', items: s.income.map((c) => this.withCategory(c)) },
      { title: 'Savings', verb: 'saved', items: s.savings.map((c) => this.withCategory(c)) },
    ].filter((section) => section.items.length > 0);
  });

  private withCategory(status: CategoryStatus) {
    const category = this.store.categoriesById().get(status.categoryId);
    return {
      ...status,
      name: category?.name ?? 'Category',
      icon: (category?.icon ?? 'box') as IconName,
      color: category?.color ?? 'var(--color-cat-misc)',
    };
  }

  protected isOver(status: AmountStatus): boolean {
    return planDisplayState(status) === 'over';
  }

  protected stateColor(status: AmountStatus): string {
    switch (planDisplayState(status)) {
      case 'unset':
        return 'var(--color-ink-muted)';
      case 'over':
        return 'var(--color-negative)';
      case 'done':
        return 'var(--color-positive)';
      case 'left':
        return 'var(--color-ink)';
    }
  }
}
