import { Component, DoCheck, computed, inject, input, signal } from '@angular/core';
import { AnalysisService } from '../core/analysis.service';
import { CalibrationService } from '../core/calibration.service';
import { ResidualAiService } from '../core/residual-ai.service';
import { DataService } from '../core/data.service';
import { FoodPatterns, avisosParaLaPrevision, foodPatterns } from '../core/food-patterns';
import { DayRecord } from '../core/models';
import { DayAnalysis, Level, PatternFinding, analyzeDay, analyzePatterns, formatearHora, mealCarbs, modelFit, residualHook } from '../core/predict';
import { addDays, jsonCanonico, formatearNumero } from '../core/util';
import { GlucoseChart } from './glucose-chart';

const LEVEL_ICON: Record<Level, string> = { alerta: '⚠', atencion: '!', info: 'i', ok: '✓' };
/** Días anteriores en los que se buscan alimentos y combinaciones que acaban en pico, para avisar junto a la previsión. */
const DIAS_DE_PATRONES_PARA_LA_PREVISION = 90;
const CONF: Record<'alta' | 'media' | 'baja', string> = { alta: 'Fiabilidad alta', media: 'Fiabilidad media', baja: 'Fiabilidad baja' };

/**
 * Panel del final del día: curva de glucemia (medida + prevista), resumen,
 * desviaciones, recomendaciones por comida y patrones de los últimos días.
 * Todo es informativo: no cambia ninguna dosis.
 */
@Component({
  selector: 'app-day-curve',
  imports: [GlucoseChart],
  template: `
    <section class="card day-curve" aria-label="Curva de glucemia del día">
      <h3>Curva de glucemia</h3>
      @if (iaResiduos.notice()) {
        <p class="rec info">
          <span class="rec-ic" aria-hidden="true">i</span>
          Hay datos suficientes para probar la corrección con inteligencia artificial (TensorFlow.js), que es opcional y está desactivada. Puedes activarla en Ajustes.
          <button type="button" class="btn ghost small" (click)="iaResiduos.dismiss()">Entendido</button>
        </p>
      }
      <app-glucose-chart [analysis]="analysis()" [sensor]="day().sensor" [bands]="bands()" />

      <dl class="summary tight">
        <div><dt>Insulina rápida</dt><dd>{{ formatoNumero(totals().rapid) }} U</dd></div>
        <div><dt>Insulina lenta</dt><dd>{{ formatoNumero(totals().lenta) }} U</dd></div>
        <div>
          <dt>Hidratos anotados</dt>
          <dd>
            {{ formatoNumero(totals().carbs, 0) }} g
            @if (totals().carbs > 0) { · {{ formatoNumero(totals().carbs / gramosPorRacion(), 2) }} rac. }
          </dd>
        </div>
        @if (carbTarget(); as objetivoHidratos) {
          <div><dt>Referencia diaria</dt><dd>≈ {{ formatoNumero(objetivoHidratos, 0) }} g</dd></div>
        }
      </dl>
      @if (totals().unknownFoods) {
        <p class="muted small">Algunos alimentos no se han podido contar (nombre fuera del catálogo o cantidad sin g/ml).</p>
      }

      @if (iaResiduos.active()) {
        <p class="muted small">La curva prevista incluye la corrección aprendida con TensorFlow.js (como máximo ±40 mg/dL). Puedes desactivarla en Ajustes.</p>
      }
      @for (grupo of analisisCalculado().general; track $index) {
        <p class="rec info"><span class="rec-ic" aria-hidden="true">i</span> {{ grupo.text }}</p>
      }

      @for (episodio of analisisCalculado().episodes; track episodio.mealId) {
        @if (episodio.points.length > 1 || episodio.recs.length) {
          <article class="episode">
            <header>
              <strong>{{ episodio.name }}</strong>
              <span class="muted small">desde las {{ formatoHora(episodio.t0) }} · {{ episodio.g0 }} mg/dL</span>
              @if (episodio.points.length > 1) {
                <span class="chip" [class.warn]="episodio.confidence !== 'alta'">{{ textoConfianza(episodio.confidence) }}</span>
              }
            </header>
            @if (episodio.points.length > 1) {
              <p class="muted small">
                Previsto: mínimo ≈ {{ formatoNumero(episodio.nadir?.g, 0) }} mg/dL ({{ formatoHora(episodio.nadir?.t ?? 0) }}) · máximo ≈ {{ formatoNumero(episodio.peak?.g, 0) }} mg/dL ({{ formatoHora(episodio.peak?.t ?? 0) }})
                @if (episodio.meanDev !== null) { · desviación media {{ episodio.meanDev > 0 ? '+' : '' }}{{ formatoNumero(episodio.meanDev, 0) }} mg/dL }
              </p>
            }
            @for (recomendacion of episodio.recs; track $index) {
              <p class="rec" [class]="'rec ' + recomendacion.level"><span class="rec-ic" aria-hidden="true">{{ icon(recomendacion.level) }}</span> {{ recomendacion.text }}</p>
            }
          </article>
        }
      }

      <div class="patterns">
        <button type="button" class="btn ghost" [disabled]="loadingPat()" (click)="loadPatterns()">
          {{ loadingPat() ? 'Analizando…' : 'Buscar patrones en los últimos 14 días' }}
        </button>
        @if (patterns(); as patrones) {
          @for (hallazgo of patrones.findings; track $index) {
            <p class="rec" [class]="'rec ' + hallazgo.level"><span class="rec-ic" aria-hidden="true">{{ icon(hallazgo.level) }}</span> {{ hallazgo.text }}</p>
          }
          <p class="muted small">Basado en {{ patrones.daysUsed }} día(s) con mediciones tras las comidas.</p>
          @if (food(); as patronesAlimentos) {
            @if (!patronesAlimentos.findings.length) {
              <p class="muted small">
                Alimentos: {{ patronesAlimentos.episodes < 8 ? 'aún hay pocas comidas con alimentos y hora para buscar patrones por alimento.' : 'ningún alimento se repite con subidas o bajadas de glucemia de forma clara.' }}
              </p>
            }
            <p class="muted small">
              Alimentos: {{ patronesAlimentos.episodes }} comidas valoradas ({{ patronesAlimentos.hyper }} con glucemia por encima de 180 y {{ patronesAlimentos.hypo }} por debajo de 70 en las 4 h siguientes).
              Son pistas, no causas: pueden influir la dosis, la cantidad, el ejercicio u otras cosas.
            </p>
          }
        }
      </div>

      <p class="disclaimer">
        La curva prevista es una estimación con un modelo sencillo (insulina rápida, hidratos y flecha del sensor). El ejercicio solo se incluye si se ha aprendido de vuestras curvas (se indica en el aviso); no tiene en cuenta
        estrés, enfermedad ni la insulina lenta, y no sustituye la pauta de vuestro equipo médico: no la uséis para decidir dosis.
      </p>
    </section>
  `,
})
export class DayCurve implements DoCheck {
  private readonly data = inject(DataService);
  private readonly analysisSvc = inject(AnalysisService);
  private readonly calib = inject(CalibrationService);
  protected readonly iaResiduos = inject(ResidualAiService);
  readonly day = input.required<DayRecord>();

  protected readonly formatoNumero = formatearNumero;
  protected readonly formatoHora = formatearHora;
  protected readonly icon = (nivel: Level) => LEVEL_ICON[nivel];
  protected readonly textoConfianza = (confianza: 'alta' | 'media' | 'baja') => CONF[confianza];

  protected readonly analisisCalculado = signal<DayAnalysis>({ measured: [], doses: [], episodes: [], general: [], ready: false });
  protected readonly analysis = computed(() => this.analisisCalculado());
  /** Errores pasados de la previsión (últimos 180 días) para dibujar la banda de incertidumbre. */
  protected readonly bands = computed(() => this.analysisSvc.bands());
  protected readonly patterns = signal<{ findings: PatternFinding[]; daysUsed: number } | null>(null);
  protected readonly loadingPat = signal(false);
  protected readonly food = signal<FoodPatterns | null>(null);

  private huellaAnalisis = '';
  private huellaAjustes = '';
  private ensured = '';

  ngDoCheck(): void {
    // El día se edita "in situ": recalculamos cuando cambia su contenido o la configuración.
    const ajustes = this.data.settings();
    // el ajuste aprendido de las curvas del sensor (se carga con el historial) también cambia la previsión
    const uid = this.data.viewUid();
    if (this.ensured !== uid) {
      this.ensured = uid;
      void this.calib.ensure(); // carga el historial una vez por niño: de él sale el ajuste de la previsión
    }
    const setKey = jsonCanonico([ajustes.isf, ajustes.model, ajustes.gramsPerRation, ajustes.unitsPerRation]);
    if (setKey !== this.huellaAjustes) {
      this.huellaAjustes = setKey;
      this.calib.refit(); // si cambian el factor o la ratio, el ajuste anterior ya no vale
    }
    const key = jsonCanonico([this.day(), ajustes.isf, ajustes.model, ajustes.gramsPerRation, ajustes.unitsPerRation, ajustes.targetGlucose, this.data.foods().length, modelFit(), this.iaResiduos.version(), this.calib.history().length]);
    if (key === this.huellaAnalisis) return;
    this.huellaAnalisis = key;
    const analisis = analyzeDay(this.day(), ajustes, this.data.foods(), modelFit(), residualHook());
    this.avisarDeAlimentosRepetidos(analisis);
    this.analisisCalculado.set(analisis);
    // la banda necesita el historial: se carga una vez por sesión, solo si hay alguna curva prevista que dibujar
    if (analisis.episodes.some((episodio) => episodio.points.length > 1) && !this.calib.error()) void this.analysisSvc.ensure();
  }

  /** Patrones de alimentos anteriores al día que se ve: los de ese mismo día o los posteriores no se conocían al hacer la previsión. */
  private readonly patronesAnteriores = computed(() => {
    const fecha = this.day().date;
    const primeraFecha = addDays(fecha, -DIAS_DE_PATRONES_PARA_LA_PREVISION);
    return foodPatterns(
      this.calib.history().filter((dia) => dia.date >= primeraFecha && dia.date < fecha),
      this.data.foods(),
    );
  });

  /** Añade a la previsión de cada comida lo que ya se ha repetido con sus alimentos. No cambia la curva. */
  private avisarDeAlimentosRepetidos(analisis: DayAnalysis): void {
    const patrones = this.patronesAnteriores();
    if (!patrones.findings.length) return;
    for (const episodio of analisis.episodes) {
      const comida = this.day().meals.find((candidata) => candidata.injectionId === episodio.mealId);
      if (!comida) continue;
      for (const aviso of avisosParaLaPrevision(comida, patrones, this.data.foods())) {
        episodio.recs.push({ level: aviso.sinHidratos ? 'info' : 'atencion', code: 'alimentos-repetidos', text: aviso.texto });
      }
    }
  }

  protected gramosPorRacion(): number {
    return this.data.settings().gramsPerRation || 10;
  }

  protected totals() {
    const dia = this.day();
    const foods = this.data.foods();
    let rapid = 0;
    let lenta = 0;
    let carbs = 0;
    let unknownFoods = 0;
    for (const comida of dia.meals) {
      if (comida.kind === 'lenta') lenta += comida.before.units ?? 0;
      else {
        rapid += comida.before.units ?? 0;
        const hidratosComida = mealCarbs(comida, foods, this.gramosPorRacion());
        carbs += hidratosComida.grams;
        unknownFoods += hidratosComida.unknown.length;
      }
    }
    carbs += dia.extras.reduce((acumulado, lecturaExtra) => acumulado + (lecturaExtra.extraRations ?? 0) * this.gramosPorRacion(), 0);
    return { rapid, lenta, carbs, unknownFoods };
  }

  protected carbTarget(): number | null {
    const ajustes = this.data.settings();
    if (!ajustes.dailyCalories || ajustes.dailyCalories <= 0 || !ajustes.carbPercent) return null;
    return (ajustes.dailyCalories * (ajustes.carbPercent / 100)) / 4;
  }

  protected async loadPatterns(): Promise<void> {
    this.loadingPat.set(true);
    try {
      const fechaFin = this.day().date;
      const days = await this.data.getRange(addDays(fechaFin, -13), fechaFin);
      // el día actual puede tener cambios aún sin guardar: usamos la versión en pantalla
      const merged = [...days.filter((diaGuardado) => diaGuardado.date !== fechaFin), this.day()];
      const base = analyzePatterns(merged, this.data.settings(), this.data.foods());
      // además, alimentos que se repiten antes de subidas o bajadas de glucemia
      const patronesAlimentos = foodPatterns(merged, this.data.foods());
      const extra: PatternFinding[] = patronesAlimentos.findings.map((hallazgo) => ({
        level: hallazgo.scope === 'sinHidratos' ? 'info' : hallazgo.outcome === 'hipo' ? 'alerta' : 'atencion',
        text: `${hallazgo.outcome === 'hipo' ? 'Bajadas' : 'Subidas'} · ${hallazgo.text}`,
      }));
      this.food.set(patronesAlimentos);
      this.patterns.set({
        daysUsed: base.daysUsed,
        findings: extra.length ? [...base.findings.filter((hallazgo) => hallazgo.level !== 'ok'), ...extra] : base.findings,
      });
    } finally {
      this.loadingPat.set(false);
    }
  }
}
