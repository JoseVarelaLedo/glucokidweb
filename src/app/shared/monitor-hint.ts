import { Component, computed, effect, inject, input, untracked } from '@angular/core';
import { hintFor } from '../core/calibration';
import { CalibrationService } from '../core/calibration.service';
import { DataService } from '../core/data.service';
import { Arrow } from '../core/models';

/**
 * Aviso bajo una lectura del monitor: solo aparece cuando el aprendizaje monitor–capilar ya está validado.
 * Es informativo: no sustituye al capilar.
 */
@Component({
  selector: 'app-monitor-hint',
  template: `
    @if (hint(); as pista) {
      <p class="mon-hint" [class.care]="pista.level === 'cuidado'" [class.ok]="pista.level === 'ok'" role="note">
        <span aria-hidden="true">{{ pista.level === 'cuidado' ? '⚠' : pista.level === 'ok' ? '✓' : 'ℹ' }}</span>
        <span>{{ pista.text }}</span>
      </p>
    }
  `,
})
export class MonitorHint {
  private readonly calib = inject(CalibrationService);
  private readonly data = inject(DataService);

  readonly value = input<number | null>(null);
  readonly arrow = input<Arrow | null>(null);
  readonly date = input('');

  protected readonly hint = computed(() => {
    const valor = this.value();
    return valor === null || !this.date() ? null : hintFor(this.calib.calibracion(), valor, this.arrow(), this.date(), this.data.settings().sensors);
  });

  constructor() {
    effect(() => {
      if (this.value() !== null && this.date()) untracked(() => void this.calib.ensure());
    });
  }
}
