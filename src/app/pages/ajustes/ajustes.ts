import { Component, DoCheck, OnDestroy, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AlertsService } from '../../core/alerts.service';
import { AuthService } from '../../core/auth.service';
import { PushService } from '../../core/push.service';
import { AutoSave } from '../../core/autosave';
import { DataService } from '../../core/data.service';
import { InjectionDef, RationPlan, Settings } from '../../core/models';
import { formatearNumero, round, uid } from '../../core/util';
import { makeDefaultModel, planTotal } from '../../core/defaults';
import { REGLA_FACTOR_SENSIBILIDAD, SLOTS, fitKey, planCarbs, sensitivityFactor } from '../../core/predict';
import { ResidualAiService } from '../../core/residual-ai.service';
import { AI_MIN_GAIN, MAX_CORR } from '../../core/residual-ai';
import { CalibrationService } from '../../core/calibration.service';
import { RecordsImport } from '../../shared/records-import';
import { OBS_DAYS, OBS_MAX_PRE, OBS_MIN, observedRatios } from '../../core/ratio-observed';
import { addDays, fechaDeHoy } from '../../core/util';

@Component({
  selector: 'app-ajustes',
  imports: [FormsModule, RecordsImport],
  templateUrl: './ajustes.html',
})
export class Ajustes implements DoCheck, OnDestroy {
  protected readonly data = inject(DataService);
  protected readonly auth = inject(AuthService);
  protected readonly alerts = inject(AlertsService);
  protected readonly push = inject(PushService);
  protected readonly formatearNumero = formatearNumero;
  private readonly calib = inject(CalibrationService);
  protected readonly asistenteIa = inject(ResidualAiService);
  protected readonly slots = SLOTS;
  protected readonly aiMaxCorr = MAX_CORR;
  protected readonly aiMinGain = Math.round(AI_MIN_GAIN * 100);
  protected readonly obsDays = OBS_DAYS;
  protected readonly obsMin = OBS_MIN;
  protected readonly obsMaxPre = OBS_MAX_PRE;
  /** Relación unidades/ración que se ha puesto de verdad según lo anotado (solo informativa). */
  protected readonly observed = computed(() => {
    const to = fechaDeHoy();
    return observedRatios(this.calib.history(), addDays(to, -(OBS_DAYS - 1)), to, this.data.foods(), this.data.settings().injections);
  });
  /** Ajuste del modelo de previsión con las curvas del sensor (solo informativo). */
  protected readonly fit = computed(() => {
    const ajusteModelo = this.calib.fit();
    return ajusteModelo.key === fitKey(this.data.settings()) ? ajusteModelo : null;
  });
  /** Tipos de actividad con lo aprendido, de más a menos comidas. */
  protected readonly tiposEjercicio = computed(() => Object.values(this.fit()?.exercise?.types ?? {}).sort((primero, segundo) => segundo.episodes - primero.episodes));
  protected readonly mensajeFactorSensibilidad = signal('');
  protected readonly backupBusy = signal(false);
  protected readonly backupMsg = signal('');

  private readonly auto = new AutoSave<Settings>(
    () => (this.valid() ? this.data.settings() : null),
    (ajustes) => this.data.saveSettings(ajustes),
  );

  constructor() {
    this.auto.reset(this.data.settings());
    void this.calib.ensure();
  }

  ngDoCheck(): void {
    this.auto.check();
  }

  ngOnDestroy(): void {
    void this.auto.flush();
  }

  /** Solo se guarda cuando la configuración es coherente. */
  protected valid(): boolean {
    const ajustes = this.data.settings();
    return (
      ajustes.injections.length > 0 &&
      ajustes.injections.every((administracion) => administracion.name.trim().length > 0 && administracion.maxUnits > 0 && (administracion.defaultUnits == null || (administracion.defaultUnits >= 0 && administracion.defaultUnits <= administracion.maxUnits)) && planTotal(administracion.plan) <= 100) &&
      ajustes.gramsPerRation > 0 &&
      ajustes.unitsPerRation >= 0 &&
      ajustes.doseStep > 0
    );
  }

  /** Opciones de "unidades por defecto": de 0 hasta el máximo, con el escalón configurado. */
  protected defaultOptions(administracion: InjectionDef): number[] {
    const step = this.data.settings().doseStep || 0.5;
    const max = Math.min(Math.max(administracion.maxUnits || 0, 0), 100);
    const out: number[] = [];
    for (let indice = 1; indice <= Math.round(max / step); indice++) out.push(round(indice * step, 2));
    const unidadesActuales = administracion.defaultUnits;
    if (unidadesActuales != null && unidadesActuales > 0 && !out.includes(unidadesActuales)) out.push(unidadesActuales);
    return out.sort((primero, segundo) => primero - segundo);
  }

  /** Opciones para las raciones previstas: de media en media, hasta 20. */
  protected readonly planOptions = Array.from({ length: 40 }, (_, indice) => (indice + 1) * 0.5);

  protected planValue(administracion: InjectionDef, grupoRaciones: keyof RationPlan): number | null {
    return administracion.plan?.[grupoRaciones] ?? null;
  }

  protected setPlan(administracion: InjectionDef, grupoRaciones: keyof RationPlan, raciones: number | null): void {
    administracion.plan = { ...(administracion.plan ?? {}), [grupoRaciones]: raciones };
  }

  /** Raciones de hidratos previstas al día (harinas + fruta, sin verduras; solo comidas con insulina rápida) y gramos que suponen. */
  protected dayPlan(): { rations: number; grams: number } | null {
    const ajustes = this.data.settings();
    const rations = ajustes.injections.filter((administracion) => administracion.kind === 'rapida').reduce((acumulado, pauta) => acumulado + planCarbs(pauta.plan), 0);
    return rations > 0 ? { rations, grams: rations * (ajustes.gramsPerRation || 10) } : null;
  }

  protected carbReference(): number | null {
    const ajustes = this.data.settings();
    return ajustes.dailyCalories && ajustes.dailyCalories > 0 && ajustes.carbPercent ? (ajustes.dailyCalories * (ajustes.carbPercent / 100)) / 4 : null;
  }

  protected addInjection(): void {
    this.data.settings().injections.push({ id: uid(), name: 'Nueva administración', kind: 'rapida', maxUnits: 20, defaultUnits: null });
  }

  protected removeInjection(indice: number): void {
    const ajustes = this.data.settings();
    if (ajustes.injections.length <= 1) return;
    if (confirm(`¿Quitar «${ajustes.injections[indice].name}»? Los días ya registrados conservan sus datos.`)) {
      ajustes.injections.splice(indice, 1);
    }
  }

  protected move(indiceOrigen: number, direccion: -1 | 1): void {
    const list = this.data.settings().injections;
    const indiceDestino = indiceOrigen + direccion;
    if (indiceDestino < 0 || indiceDestino >= list.length) return;
    [list[indiceOrigen], list[indiceDestino]] = [list[indiceDestino], list[indiceOrigen]];
  }

  /* ---------- calorías ---------- */

  protected carbGramsPerDay(): number | null {
    const ajustes = this.data.settings();
    if (!ajustes.dailyCalories || ajustes.dailyCalories <= 0 || !ajustes.carbPercent) return null;
    return (ajustes.dailyCalories * (ajustes.carbPercent / 100)) / 4; // 4 kcal por gramo de hidratos
  }

  protected rationsPerDay(): number | null {
    const gramosHidratos = this.carbGramsPerDay();
    const gramosPorRacion = this.data.settings().gramsPerRation;
    return gramosHidratos === null || !gramosPorRacion ? null : gramosHidratos / gramosPorRacion;
  }

  /* ---------- factor de sensibilidad ---------- */

  protected totalDaily(): number {
    const ajustes = this.data.settings();
    return (ajustes.dailyRapid || 0) + (ajustes.dailyLenta || 0);
  }

  protected calcularFactorSensibilidad(): void {
    const ajustes = this.data.settings();
    const resultado = sensitivityFactor(ajustes.dailyRapid || 0, ajustes.dailyLenta || 0);
    if (!resultado) {
      this.mensajeFactorSensibilidad.set('Introduce las unidades diarias de rápida y/o lenta para calcularlo.');
      return;
    }
    ajustes.isf = resultado.isf;
    this.mensajeFactorSensibilidad.set(`Factor de sensibilidad calculado y guardado: 1 U baja ≈ ${formatearNumero(resultado.isf, 1)} mg/dL (${REGLA_FACTOR_SENSIBILIDAD} ÷ ${formatearNumero(resultado.total, 1)} U al día).`);
  }

  /* ---------- modelo predictivo ---------- */

  protected resetModel(): void {
    this.data.settings().model = makeDefaultModel();
  }

  /* ---------- copia de seguridad ---------- */

  protected async backup(): Promise<void> {
    this.backupBusy.set(true);
    this.backupMsg.set('');
    try {
      const blob = await this.data.exportAll();
      const enlace = document.createElement('a');
      enlace.href = URL.createObjectURL(blob);
      enlace.download = `glucokid-copia-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(enlace);
      enlace.click();
      enlace.remove();
      setTimeout(() => URL.revokeObjectURL(enlace.href), 2000);
      this.backupMsg.set('Copia descargada. Guárdala en un lugar seguro (contiene datos de salud).');
    } catch (error) {
      this.backupMsg.set('No se ha podido generar la copia. ' + (error instanceof Error ? error.message : ''));
    } finally {
      this.backupBusy.set(false);
    }
  }
}
