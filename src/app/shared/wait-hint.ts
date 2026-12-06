import { Component, DoCheck, computed, inject, input, signal } from '@angular/core';
import { AnalysisService } from '../core/analysis.service';
import { CalibrationService } from '../core/calibration.service';
import { DataService } from '../core/data.service';
import { adviseWait, waitGate, waitStats } from '../core/meal-wait';
import { DayRecord, Meal } from '../core/models';
import { jsonCanonico, fechaDeHoy } from '../core/util';

interface View {
  kind: 'advice' | 'note';
  head?: string;
  detail?: string;
  evidence?: string | null;
  text?: string;
}

/**
 * Debajo del campo «Hora a la que va a comer»: sugerencia, solo informativa, de cuándo empezar a comer tras inyectar (ver `core/meal-wait.ts`).
 * Aparece en el día de hoy cuando la comida tiene hora, glucemia y dosis de rápida y todavía no se ha anotado la hora de comer.
 */
@Component({
  selector: 'app-wait-hint',
  template: `
    @if (vista(); as consejo) {
      @if (consejo.kind === 'advice') {
        <div class="wait-hint" role="note" aria-label="Hora recomendada para empezar a comer">
          <p class="rec info"><span class="rec-ic" aria-hidden="true">i</span> <strong>{{ consejo.head }}</strong></p>
          <p class="muted small">{{ consejo.detail }}</p>
          @if (consejo.evidence) {
            <p class="muted small">{{ consejo.evidence }}</p>
          }
          <p class="muted small">Es solo informativo: no cambia ninguna dosis ni sustituye la pauta de vuestro equipo médico.</p>
        </div>
      } @else {
        <p class="muted small" role="note">{{ consejo.text }}</p>
      }
    }
  `,
})
export class WaitHint implements DoCheck {
  private readonly data = inject(DataService);
  private readonly calib = inject(CalibrationService);
  private readonly analysis = inject(AnalysisService);

  readonly day = input.required<DayRecord>();
  readonly meal = input.required<Meal>();

  protected readonly vista = signal<View | null>(null);
  /** Espera habitual y contraste con el historial: solo cambian al cargar el historial. */
  private readonly stats = computed(() => waitStats(this.calib.history()));
  private huellaEstado = '';
  private ensured = '';

  ngDoCheck(): void {
    const dia = this.day();
    const comida = this.meal();
    const visible =
      comida.kind === 'rapida' && dia.date === fechaDeHoy() && !comida.foodTime && (comida.before.units ?? 0) > 0 && !!comida.before.time && comida.before.value !== null && comida.before.value !== undefined;
    if (!visible) {
      if (this.vista()) this.vista.set(null);
      this.huellaEstado = '';
      return;
    }
    const uid = this.data.viewUid();
    if (this.ensured !== uid) {
      this.ensured = uid;
      void this.calib.ensure(); // historial: de él salen el ajuste del modelo y la espera habitual
      void this.analysis.ensure(); // y la evaluación de la previsión (fiabilidad)
    }
    const ajustes = this.data.settings();
    const fit = this.calib.fit();
    const bands = this.analysis.bands();
    const key = jsonCanonico([dia.date, dia.meals, dia.extras, ajustes.isf, ajustes.gramsPerRation, ajustes.unitsPerRation, ajustes.model, ajustes.injections, this.data.foods().length, fit, bands?.ready, bands?.wide, bands?.have, this.stats()]);
    if (key === this.huellaEstado) return;
    this.huellaEstado = key;

    const gate = waitGate(fit, bands);
    if (!gate.ok) {
      this.vista.set({ kind: 'note', text: `Sugerencia de hora para empezar a comer: todavía se está aprendiendo (${gate.why}).` });
      return;
    }
    const consejo = adviseWait(dia, comida, ajustes, this.data.foods(), fit, this.stats());
    this.vista.set(consejo.ok ? { kind: 'advice', head: consejo.head, detail: consejo.detail, evidence: consejo.evidence } : { kind: 'note', text: `No se sugiere hora para empezar a comer: ${consejo.reason}.` });
  }
}
