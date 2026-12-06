import { Component, model } from '@angular/core';
import { ARROWS, Arrow } from '../core/models';

@Component({
  selector: 'app-arrow-picker',
  template: `
    <div class="arrows" role="radiogroup" aria-label="Flecha del monitor">
      @for (flecha of options; track flecha.key) {
        <button
          type="button"
          role="radio"
          class="arrow-btn"
          [class.on]="arrow() === flecha.key"
          [attr.aria-checked]="arrow() === flecha.key"
          [attr.aria-label]="flecha.label"
          [title]="flecha.label"
          (click)="pick(flecha.key)"
        >
          <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" [style.transform]="'rotate(' + flecha.deg + 'deg)'">
            <path d="M4 12h15M13 5.5l6.5 6.5-6.5 6.5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>
      }
    </div>
  `,
})
export class ArrowPicker {
  readonly arrow = model<Arrow | null>(null);
  protected readonly options = ARROWS;

  protected pick(key: Arrow): void {
    this.arrow.set(this.arrow() === key ? null : key);
  }
}
