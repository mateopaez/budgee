import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { RouterLink } from '@angular/router';
import type { RecurringCadence, RecurringPayment } from '../../core/models';
import { BudgetStore } from '../../core/state/budget-store';
import { centsToInputString, parseMoneyToCents } from '../../core/util/currency.util';
import { dueInLabel, shortDateLabel } from '../../core/util/date.util';
import { ConfirmService } from '../../shared/ui/confirm.service';
import { CategoryMark } from '../../shared/ui/category-mark';
import { Icon } from '../../shared/ui/icon';
import { MoneyFormat } from '../../shared/ui/money.service';
import { OptionPickerSheet, type PickerOption } from '../../shared/ui/option-picker-sheet';
import { SelectOnFocus } from '../../shared/ui/select-on-focus';
import { SheetShell } from '../../shared/ui/sheet-shell';
import { RecurringMark } from './recurring-mark';

const CADENCES: readonly RecurringCadence[] = [
  'weekly',
  'biweekly',
  'monthly',
  'quarterly',
  'yearly',
];
type PickerKind = 'category' | 'cadence' | null;

@Component({
  selector: 'app-bills-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    RouterLink,
    ReactiveFormsModule,
    Icon,
    RecurringMark,
    SheetShell,
    CategoryMark,
    OptionPickerSheet,
    SelectOnFocus,
  ],
  host: { class: 'flex min-h-[100dvh] flex-col' },
  template: `
    <header
      class="relative overflow-hidden px-5 pb-8"
      style="background: linear-gradient(160deg, #fdf0d8 0%, #fbe4b8 100%); padding-top: calc(var(--safe-top) + 1rem)"
    >
      <div
        aria-hidden="true"
        class="absolute -top-12 -right-14 size-52 rounded-full"
        style="background: radial-gradient(circle at 35% 35%, #ffd34d, #f5b722 70%)"
      ></div>
      <div class="relative flex items-center gap-3">
        <a
          routerLink="/save"
          class="flex size-11 items-center justify-center rounded-full bg-black/10 text-[#1b1b1b]"
          aria-label="Back to bills overview"
          ><app-icon name="chevronLeft" [size]="22"
        /></a>
        <button
          type="button"
          class="ml-auto flex min-h-11 items-center gap-2 rounded-full bg-[#1b1b1b] px-4 text-[0.9rem] font-semibold text-white"
          (click)="startCreate()"
        >
          <app-icon name="plus" [size]="18" /> Add bill
        </button>
      </div>
      <h1 class="relative mt-5 text-[2rem] leading-tight font-bold text-[#1b1b1b]">Your bills</h1>
      <p class="relative mt-2 max-w-[30ch] text-[0.95rem] text-[#1b1b1b]/75">
        Add the payments you want to remember and keep their next dates in one place.
      </p>
    </header>

    <main class="mt-4 flex-1 px-4" style="padding-bottom: var(--nav-clearance)">
      @if (bills().length === 0) {
        <section class="rounded-[1.5rem] bg-raised p-7 text-center">
          <span
            class="mx-auto flex size-12 items-center justify-center rounded-full bg-sunken text-ink-muted"
          >
            <app-icon name="calendar" [size]="22" />
          </span>
          <h2 class="mt-4 text-[1.1rem] font-semibold text-ink">No bills added yet</h2>
          <p class="mx-auto mt-2 max-w-[28ch] text-[0.9rem] leading-relaxed text-ink-muted">
            Add a bill, choose how often it repeats, and set the next payment date.
          </p>
          <button
            type="button"
            class="mt-5 min-h-11 rounded-full bg-accent px-5 font-semibold text-accent-ink"
            (click)="startCreate()"
          >
            Add your first bill
          </button>
        </section>
      } @else {
        <p
          class="mb-3 px-1 text-[0.78rem] font-semibold tracking-[0.12em] text-ink-muted uppercase"
        >
          Upcoming
        </p>
        <ul class="flex flex-col gap-3">
          @for (bill of bills(); track bill.id) {
            <li>
              <button
                type="button"
                class="flex min-h-[5.5rem] w-full items-center gap-3 rounded-[1.25rem] bg-raised p-4 text-left"
                [attr.aria-label]="'Edit ' + bill.merchant + ', ' + bill.due + ', ' + bill.date"
                (click)="startEdit(bill)"
              >
                <app-recurring-mark [merchant]="bill.merchant" [color]="bill.color" [size]="52" />
                <span class="min-w-0 flex-1">
                  <span class="block truncate text-[1rem] font-semibold text-ink">{{
                    bill.merchant
                  }}</span>
                  <span class="block text-[0.88rem] text-ink-muted"
                    >{{ money.fmt(bill.amountCents) }} · {{ cadenceLabel(bill.cadence) }}</span
                  >
                  <span class="mt-1 block text-[0.82rem] font-semibold text-ink"
                    >{{ bill.due }}
                    <span class="font-normal text-ink-faint">· {{ bill.date }}</span></span
                  >
                </span>
                <app-icon name="chevronRight" [size]="18" class="text-ink-faint" />
              </button>
            </li>
          }
        </ul>
      }
    </main>

    @if (editing()) {
      <app-sheet-shell [title]="editingId() ? 'Edit bill' : 'New bill'" (dismiss)="closeEditor()">
        <form id="bill-form" [formGroup]="form" (ngSubmit)="save()">
          <div class="flex flex-col items-center pt-2">
            <label class="sr-only" for="bill-amount">Bill amount in Canadian dollars</label>
            <div class="flex items-baseline gap-1">
              <span class="text-[1.6rem] font-semibold text-ink-muted">$</span>
              <input
                id="bill-amount"
                type="text"
                inputmode="decimal"
                autocomplete="off"
                formControlName="amount"
                appSelectOnFocus
                class="w-[7.5ch] rounded-xl bg-transparent text-center text-[3rem] leading-none font-semibold text-ink"
                [style.box-shadow]="
                  submitted() && amountInvalid() ? '0 0 0 2px var(--color-negative)' : null
                "
                [attr.aria-invalid]="submitted() && amountInvalid() ? true : null"
                [attr.aria-describedby]="
                  submitted() && amountInvalid() ? 'bill-amount-error' : null
                "
                placeholder="0.00"
              />
            </div>
            @if (submitted() && amountInvalid()) {
              <p
                id="bill-amount-error"
                class="mt-2 text-center text-[0.88rem] text-negative"
                role="alert"
              >
                Enter an amount greater than zero.
              </p>
            }
          </div>

          <div class="mt-6 border-t border-line">
            <div class="flex min-h-[3.75rem] items-center gap-3 border-b border-line">
              <span
                class="flex size-9 items-center justify-center text-ink-muted"
                aria-hidden="true"
              >
                <app-icon name="pencil" [size]="22" />
              </span>
              <label class="sr-only" for="bill-name">Bill name</label>
              <input
                id="bill-name"
                type="text"
                formControlName="merchant"
                autocomplete="organization"
                maxlength="80"
                class="min-h-[3.5rem] min-w-0 flex-1 bg-transparent text-[1rem] text-ink placeholder:text-ink-faint"
                [attr.aria-invalid]="submitted() && merchantInvalid() ? true : null"
                placeholder="Add a bill name"
              />
            </div>
            @if (submitted() && merchantInvalid()) {
              <p class="border-b border-line py-2 pl-12 text-[0.85rem] text-negative" role="alert">
                Enter a bill name.
              </p>
            }

            <button
              type="button"
              class="flex min-h-[3.75rem] w-full items-center gap-3 border-b border-line text-left"
              (click)="picker.set('category')"
            >
              <app-category-mark [icon]="categoryIcon()" [color]="categoryColor()" [size]="38" />
              <span class="flex-1 text-[1rem] text-ink-muted"
                >Category: <span class="font-semibold text-ink">{{ categoryName() }}</span></span
              >
              <app-icon name="chevronRight" [size]="18" />
            </button>

            <label class="flex min-h-[3.75rem] items-center gap-3 border-b border-line">
              <span
                class="flex size-9 items-center justify-center text-ink-muted"
                aria-hidden="true"
              >
                <app-icon name="calendar" [size]="22" />
              </span>
              <span class="sr-only">Next payment date</span>
              <span class="flex-1 text-[1rem] text-ink">Next payment</span>
              <input
                type="date"
                formControlName="nextDueOn"
                [min]="today()"
                class="min-h-11 max-w-[9.5rem] bg-transparent text-right text-[0.95rem] font-semibold text-ink"
              />
            </label>
            @if (submitted() && dateInvalid()) {
              <p class="border-b border-line py-2 pl-12 text-[0.85rem] text-negative" role="alert">
                Choose today or a future date.
              </p>
            }

            <button
              type="button"
              class="flex min-h-[3.75rem] w-full items-center gap-3 border-b border-line text-left"
              (click)="picker.set('cadence')"
            >
              <span
                class="flex size-9 items-center justify-center text-ink-muted"
                aria-hidden="true"
              >
                <app-icon name="repeat" [size]="22" />
              </span>
              <span class="flex-1 text-[1rem] text-ink">{{
                cadenceLabel(form.controls.cadence.value)
              }}</span>
              <app-icon name="chevronRight" [size]="18" />
            </button>
          </div>
        </form>
        <div sheetFooter class="flex items-center gap-3 pt-4">
          @if (editingId()) {
            <button
              type="button"
              class="flex size-14 items-center justify-center rounded-full bg-raised-2 text-ink"
              aria-label="Delete bill"
              title="Delete bill"
              (click)="remove()"
            >
              <app-icon name="trash" [size]="22" />
            </button>
          }
          <button
            type="submit"
            form="bill-form"
            class="min-h-[3.5rem] flex-1 rounded-full bg-white text-[1rem] font-semibold tracking-[0.08em] text-ink-inverse uppercase"
          >
            Save
          </button>
        </div>
      </app-sheet-shell>
    }

    @switch (picker()) {
      @case ('category') {
        <app-option-picker-sheet
          title="Expense categories"
          [options]="categoryOptions()"
          [selected]="form.controls.categoryId.value"
          (choose)="chooseCategory($event)"
          (cancel)="picker.set(null)"
        />
      }
      @case ('cadence') {
        <app-option-picker-sheet
          title="Repeat"
          [options]="cadenceOptions"
          [searchable]="false"
          [selected]="form.controls.cadence.value"
          (choose)="chooseCadence($event)"
          (cancel)="picker.set(null)"
        />
      }
    }
  `,
})
export class BillsPage {
  private readonly store = inject(BudgetStore);
  private readonly fb = inject(FormBuilder);
  private readonly confirm = inject(ConfirmService);
  protected readonly money = inject(MoneyFormat);
  protected readonly cadences = CADENCES;
  protected readonly today = this.store.today;
  protected readonly editing = signal(false);
  protected readonly editingId = signal<string | null>(null);
  protected readonly submitted = signal(false);
  protected readonly picker = signal<PickerKind>(null);
  protected readonly categories = computed(() =>
    this.store.categories().filter((category) => category.kind === 'expense' && !category.archived),
  );
  protected readonly categoryOptions = computed<readonly PickerOption[]>(() => {
    const groups = this.store.groupsById();
    return this.categories().map((category) => ({
      id: category.id,
      label: category.name,
      icon: category.icon,
      color: category.color,
      groupName: groups.get(category.groupId)?.name,
    }));
  });
  protected readonly cadenceOptions: readonly PickerOption[] = CADENCES.map((cadence) => ({
    id: cadence,
    label: this.cadenceLabel(cadence),
  }));
  protected readonly form = this.fb.nonNullable.group({
    merchant: ['', [Validators.required, Validators.maxLength(80)]],
    amount: ['', Validators.required],
    cadence: ['monthly' as RecurringCadence, Validators.required],
    nextDueOn: ['', Validators.required],
    categoryId: ['', Validators.required],
  });
  protected readonly bills = computed(() => {
    const categories = this.store.categoriesById();
    const today = this.today();
    return [...this.store.recurringPayments()]
      .sort((a, b) => a.nextDueOn.localeCompare(b.nextDueOn))
      .map((bill) => ({
        ...bill,
        color: categories.get(bill.categoryId)?.color ?? 'var(--color-cat-housing)',
        due: dueInLabel(bill.nextDueOn, today),
        date: shortDateLabel(bill.nextDueOn),
      }));
  });
  protected amountInvalid(): boolean {
    const amount = parseMoneyToCents(this.form.controls.amount.value);
    return amount === null || amount <= 0;
  }
  protected merchantInvalid(): boolean {
    return this.form.controls.merchant.value.trim().length === 0;
  }
  protected dateInvalid(): boolean {
    const date = this.form.controls.nextDueOn.value;
    return !date || date < this.today();
  }
  protected cadenceLabel(cadence: RecurringCadence): string {
    return cadence === 'biweekly'
      ? 'Every 2 weeks'
      : cadence.charAt(0).toUpperCase() + cadence.slice(1);
  }
  protected categoryName(): string {
    return this.store.categoriesById().get(this.form.controls.categoryId.value)?.name ?? 'Choose';
  }
  protected categoryIcon() {
    return this.store.categoriesById().get(this.form.controls.categoryId.value)?.icon ?? 'banknote';
  }
  protected categoryColor(): string {
    return (
      this.store.categoriesById().get(this.form.controls.categoryId.value)?.color ??
      'var(--color-cat-bills)'
    );
  }
  protected chooseCategory(id: string): void {
    this.form.controls.categoryId.setValue(id);
    this.picker.set(null);
  }
  protected chooseCadence(id: string): void {
    this.form.controls.cadence.setValue(id as RecurringCadence);
    this.picker.set(null);
  }
  protected startCreate(): void {
    this.editingId.set(null);
    this.submitted.set(false);
    this.form.reset({
      merchant: '',
      amount: '',
      cadence: 'monthly',
      nextDueOn: this.today(),
      categoryId: this.categories()[0]?.id ?? '',
    });
    this.editing.set(true);
  }
  protected startEdit(payment: RecurringPayment): void {
    this.editingId.set(payment.id);
    this.submitted.set(false);
    this.form.reset({
      merchant: payment.merchant,
      amount: centsToInputString(payment.amountCents),
      cadence: payment.cadence,
      nextDueOn: payment.nextDueOn,
      categoryId: payment.categoryId,
    });
    this.editing.set(true);
  }
  protected closeEditor(): void {
    this.picker.set(null);
    this.editing.set(false);
    this.editingId.set(null);
  }
  protected save(): void {
    this.submitted.set(true);
    const amountCents = parseMoneyToCents(this.form.controls.amount.value);
    const value = this.form.getRawValue();
    const merchant = value.merchant.trim();
    if (
      this.form.invalid ||
      !merchant ||
      amountCents === null ||
      amountCents <= 0 ||
      this.dateInvalid()
    )
      return;
    const draft = {
      merchant,
      categoryId: value.categoryId,
      amountCents,
      cadence: value.cadence,
      nextDueOn: value.nextDueOn,
    };
    const id = this.editingId();
    if (id) this.store.updateRecurringPayment(id, draft);
    else this.store.addRecurringPayment(draft);
    this.closeEditor();
  }
  protected async remove(): Promise<void> {
    const id = this.editingId();
    if (!id) return;
    const confirmed = await this.confirm.ask({
      title: 'Delete this bill?',
      message: 'It will be removed from your upcoming bills.',
      confirmLabel: 'Delete bill',
    });
    if (!confirmed) return;
    this.store.deleteRecurringPayment(id);
    this.closeEditor();
  }
}
