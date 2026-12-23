import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { BudgetStore } from '../../core/state/budget-store';
import { Icon } from './icon';
import { MoneyFormat } from './money.service';

/** Spending in categories with no plan. Opens the transactions behind the figure. */
@Component({
  selector: 'app-outside-budget-link',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon],
  host: { class: 'block' },
  template: `
    @if (cents() > 0) {
      <a
        routerLink="/overview"
        [queryParams]="{ tab: 'list', show: 'outside-budget' }"
        class="mt-3 flex min-h-11 items-center gap-2 border-t border-line pt-3 text-[0.95rem] text-ink"
      >
        <span class="flex-1">Outside your budget</span>
        <span class="font-semibold">{{ money.summary(cents()) }}</span>
        <app-icon name="chevronRight" [size]="18" />
      </a>
    }
  `,
})
export class OutsideBudgetLink {
  private readonly store = inject(BudgetStore);
  protected readonly money = inject(MoneyFormat);
  protected readonly cents = computed(() => this.store.summary()?.otherExpensesCents ?? 0);
}
