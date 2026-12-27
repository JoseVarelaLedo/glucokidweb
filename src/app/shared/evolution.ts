import { Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { DataService } from '../core/data.service';
import {
  Bucket,
  Period,
  buildBuckets,
  buildTrend,
  computeStats,
  periodLabel,
  rangeOf,
  shiftAnchor,
} from '../core/evolution';
import { foodPatterns } from '../core/food-patterns';
import { DayRecord } from '../core/models';
import { isCarbFree } from '../core/predict';
import { formatearNumero, fechaDeHoy } from '../core/util';

const ANCHO_GRAFICO = 640;
const MARGENES_GRAFICO = { l: 44, r: 12, t: 14, b: 30 };

interface Col {
  i: number;
  x: number; // centro
  w: number; // ancho de la columna
  b: Bucket;
}

const formatoSinDecimales = (valor: number | null): string => (valor === null ? '—' : Math.round(valor).toLocaleString('es-ES'));

/**
 * Evolución por semanas, meses y año: resumen de tendencia, gráficas y tabla.
 * Es informativa: no sustituye la valoración del equipo médico.
 */
@Component({
  selector: 'app-evolution',
  imports: [RouterLink],
  template: `
    <section class="card day-head">
      <button type="button" class="icon-btn" (click)="shift(-1)" [attr.aria-label]="'Anterior ' + unit()">‹</button>
      <div class="date-btn static">
        <strong>{{ label() }}</strong>
        <span class="muted">{{ isCurrent() ? 'Periodo actual' : 'Periodo pasado' }}</span>
      </div>
      <button type="button" class="icon-btn" (click)="shift(1)" [attr.aria-label]="'Siguiente ' + unit()" [disabled]="isCurrent()">›</button>
    </section>
    @if (!isCurrent()) {
      <button type="button" class="btn ghost small" (click)="goNow()">Volver a {{ nowLabel() }}</button>
    }

    @if (error()) {
      <section class="card center pad">
        <p class="error">{{ error() }}</p>
        <button type="button" class="btn primary" (click)="reload()">Reintentar</button>
      </section>
    } @else if (loading() && !loaded()) {
      <p class="center muted pad">Cargando los registros…</p>
    } @else if (loaded(); as cargado) {
      <div [class.is-loading]="loading()">
        @if (stats().n === 0) {
          <section class="card center pad">
            <p class="muted">No hay mediciones registradas en este periodo.</p>
          </section>
        } @else {
          <!-- Resumen de tendencia -->
          <section class="card evo-trend" [class.ok]="trend().tone === 'ok'" [class.warn]="trend().tone === 'atencion'">
            <h3>Tendencia</h3>
            <p class="evo-headline">
              <span aria-hidden="true">{{ trend().dir === 'mejor' ? '▲' : trend().dir === 'peor' ? '▼' : '●' }}</span>
              {{ trend().headline }}
            </p>
            @for (nota of trend().notes; track $index) {
              <p class="muted small">{{ nota }}</p>
            }
            @if (trend().inside) {
              <p class="muted small">{{ trend().inside }}</p>
            }
          </section>

          <a class="btn" routerLink="/recomendaciones" [queryParams]="{ periodo: period(), fecha: anchor() }">Ver recomendaciones</a>

          <!-- Indicadores -->
          <section class="evo-kpis" aria-label="Resumen del periodo">
            <div class="card kpi">
              <span class="kpi-l">Mediciones</span>
              <strong>{{ stats().n }}</strong>
              <span class="muted small">en {{ stats().days }} {{ stats().days === 1 ? 'día' : 'días' }}</span>
            </div>
            <div class="card kpi">
              <span class="kpi-l">Glucemia media</span>
              <strong>{{ formatoEntero(stats().mean) }} <small>mg/dL</small></strong>
              <span class="muted small">{{ formatoEntero(stats().min) }}–{{ formatoEntero(stats().max) }}</span>
            </div>
            <div class="card kpi">
              <span class="kpi-l">En rango</span>
              <strong>{{ formatoEntero(stats().pctIn) }} %</strong>
              <span class="muted small">70–180 mg/dL</span>
            </div>
            <div class="card kpi">
              <span class="kpi-l">Hipoglucemias</span>
              <strong>{{ stats().low }}</strong>
              <span class="muted small">{{ formatoNumero(stats().pctLow, 1) }} % (&lt; 70)</span>
            </div>
            <div class="card kpi">
              <span class="kpi-l">Variabilidad</span>
              <strong>{{ formatoEntero(stats().cv) }} <small>%</small></strong>
              <span class="muted small">CV · ideal &lt; 36 %</span>
            </div>
            <div class="card kpi">
              <span class="kpi-l">Insulina rápida</span>
              <strong>{{ stats().rapidPerDay === null ? '—' : formatoNumero(stats().rapidPerDay, 1) }} <small>U/día</small></strong>
              <span class="muted small">lenta {{ stats().lentaPerDay === null ? '—' : formatoNumero(stats().lentaPerDay, 1) + ' U' }}</span>
            </div>
          </section>

          <!-- Gráfica 1: glucemia -->
          <section class="card evo-chart">
            <h3>Glucemia {{ perLabel() }}</h3>
            <svg class="gchart" [attr.viewBox]="'0 0 ' + ancho + ' ' + altoGraficaMedias" role="img" [attr.aria-label]="'Glucemia media y rango de valores ' + perLabel()">
              <rect [attr.x]="margenes.l" [attr.y]="posicionYGlucosa(ejeGlucosa.max)" [attr.width]="ancho - margenes.l - margenes.r" [attr.height]="posicionYGlucosa(180) - posicionYGlucosa(ejeGlucosa.max)" class="z-high" />
              <rect [attr.x]="margenes.l" [attr.y]="posicionYGlucosa(180)" [attr.width]="ancho - margenes.l - margenes.r" [attr.height]="posicionYGlucosa(70) - posicionYGlucosa(180)" class="z-range" />
              <rect [attr.x]="margenes.l" [attr.y]="posicionYGlucosa(70)" [attr.width]="ancho - margenes.l - margenes.r" [attr.height]="posicionYGlucosa(ejeGlucosa.min) - posicionYGlucosa(70)" class="z-low" />
              @for (marca of ejeGlucosa.ticks; track marca) {
                <line [attr.x1]="margenes.l" [attr.x2]="ancho - margenes.r" [attr.y1]="posicionYGlucosa(marca)" [attr.y2]="posicionYGlucosa(marca)" class="grid" />
                <text [attr.x]="margenes.l - 6" [attr.y]="posicionYGlucosa(marca) + 4" text-anchor="end" class="axis">{{ marca }}</text>
              }
              <line [attr.x1]="margenes.l" [attr.x2]="ancho - margenes.r" [attr.y1]="posicionYGlucosa(70)" [attr.y2]="posicionYGlucosa(70)" class="limit low" />
              <line [attr.x1]="margenes.l" [attr.x2]="ancho - margenes.r" [attr.y1]="posicionYGlucosa(180)" [attr.y2]="posicionYGlucosa(180)" class="limit high" />
              @for (columna of cols(); track columna.i) {
                @if (xLabel(columna.i)) {
                  <text [attr.x]="columna.x" [attr.y]="altoGraficaMedias - 10" text-anchor="middle" class="axis">{{ columna.b.label }}</text>
                }
                @if (columna.b.n > 0 && columna.b.min !== null && columna.b.max !== null) {
                  <line [attr.x1]="columna.x" [attr.x2]="columna.x" [attr.y1]="posicionYGlucosa(columna.b.max)" [attr.y2]="posicionYGlucosa(columna.b.min)" class="evo-band" />
                }
              }
              @for (segmento of line1(); track $index) {
                <path [attr.d]="segmento" class="measured" />
              }
              @for (columna of cols(); track columna.i) {
                @if (columna.b.mean !== null) {
                  <circle [attr.cx]="columna.x" [attr.cy]="posicionYGlucosa(columna.b.mean)" r="4.5" class="evo-dot" [class.on]="indiceSeleccionado() === columna.i" />
                }
              }
              @for (columna of cols(); track columna.i) {
                <rect
                  [attr.x]="columna.x - columna.w / 2" [attr.y]="margenes.t" [attr.width]="columna.w" [attr.height]="altoGraficaMedias - margenes.t - margenes.b"
                  class="evo-hit" tabindex="0" role="button"
                  [attr.aria-label]="describe(columna.b)"
                  (mouseenter)="indiceSeleccionado.set(columna.i)" (focus)="indiceSeleccionado.set(columna.i)" (click)="toggle(columna.i)"
                  (keydown.enter)="toggle(columna.i)" (keydown.space)="toggle(columna.i); $event.preventDefault()"
                />
              }
            </svg>
            <div class="chart-legend">
              <span><i class="lg line"></i> Media</span>
              <span><i class="lg band"></i> Mínimo–máximo</span>
              <span><i class="lg dash"></i> Límites 70 y 180</span>
            </div>
          </section>

          <!-- Gráfica 2: reparto -->
          <section class="card evo-chart">
            <h3>Tiempo en cada zona {{ perLabel() }}</h3>
            <svg class="gchart" [attr.viewBox]="'0 0 ' + ancho + ' ' + altoGraficaRango" role="img" aria-label="Porcentaje de mediciones por debajo de 70, en rango y por encima de 180">
              @for (porcentaje of [0, 25, 50, 75, 100]; track porcentaje) {
                <line [attr.x1]="margenes.l" [attr.x2]="ancho - margenes.r" [attr.y1]="posicionYPorcentaje(porcentaje)" [attr.y2]="posicionYPorcentaje(porcentaje)" class="grid" />
                <text [attr.x]="margenes.l - 6" [attr.y]="posicionYPorcentaje(porcentaje) + 4" text-anchor="end" class="axis">{{ porcentaje }} %</text>
              }
              @for (columna of cols(); track columna.i) {
                @if (xLabel(columna.i)) {
                  <text [attr.x]="columna.x" [attr.y]="altoGraficaRango - 10" text-anchor="middle" class="axis">{{ columna.b.label }}</text>
                }
                @if (columna.b.n > 0) {
                  @for (tramo of stack(columna); track tramo.k) {
                    <rect [attr.x]="columna.x - barW() / 2" [attr.y]="tramo.y" [attr.width]="barW()" [attr.height]="tramo.h" [attr.class]="'evo-seg ' + tramo.k" />
                  }
                }
                <rect
                  [attr.x]="columna.x - columna.w / 2" [attr.y]="margenes.t" [attr.width]="columna.w" [attr.height]="altoGraficaRango - margenes.t - margenes.b"
                  class="evo-hit" (mouseenter)="indiceSeleccionado.set(columna.i)" (click)="toggle(columna.i)"
                />
              }
            </svg>
            <div class="chart-legend">
              <span><i class="lg sw lo"></i> Por debajo de 70</span>
              <span><i class="lg sw in"></i> En rango</span>
              <span><i class="lg sw hi"></i> Por encima de 180</span>
            </div>
          </section>

          <!-- Gráfica 3: insulina rápida -->
          @if (insulinMax() > 0) {
            <section class="card evo-chart">
              <h3>Insulina rápida {{ period() === 'anio' ? '(media diaria por mes)' : '(total del día)' }}</h3>
              <svg class="gchart" [attr.viewBox]="'0 0 ' + ancho + ' ' + altoGraficaInsulina" role="img" aria-label="Unidades de insulina rápida">
                @for (marca of ejeInsulina.ticks(); track marca) {
                  <line [attr.x1]="margenes.l" [attr.x2]="ancho - margenes.r" [attr.y1]="posicionYInsulina(marca)" [attr.y2]="posicionYInsulina(marca)" class="grid" />
                  <text [attr.x]="margenes.l - 6" [attr.y]="posicionYInsulina(marca) + 4" text-anchor="end" class="axis">{{ marca }}</text>
                }
                @for (columna of cols(); track columna.i) {
                  @if (xLabel(columna.i)) {
                    <text [attr.x]="columna.x" [attr.y]="altoGraficaInsulina - 10" text-anchor="middle" class="axis">{{ columna.b.label }}</text>
                  }
                  @if (columna.b.rapidPerDay !== null) {
                    <rect [attr.x]="columna.x - barW() / 2" [attr.y]="posicionYInsulina(columna.b.rapidPerDay)" [attr.width]="barW()" [attr.height]="posicionYInsulina(0) - posicionYInsulina(columna.b.rapidPerDay)" rx="3" class="evo-bar" />
                  }
                  <rect
                    [attr.x]="columna.x - columna.w / 2" [attr.y]="margenes.t" [attr.width]="columna.w" [attr.height]="altoGraficaInsulina - margenes.t - margenes.b"
                    class="evo-hit" (mouseenter)="indiceSeleccionado.set(columna.i)" (click)="toggle(columna.i)"
                  />
                }
              </svg>
            </section>
          }

          @if (selBucket(); as periodoSeleccionado) {
            <p class="notice chart-sel" role="status">
              <strong>{{ periodoSeleccionado.longLabel }}</strong> ·
              @if (periodoSeleccionado.n) {
                {{ periodoSeleccionado.n }} {{ periodoSeleccionado.n === 1 ? 'medición' : 'mediciones' }} · media {{ formatoEntero(periodoSeleccionado.mean) }} mg/dL ({{ formatoEntero(periodoSeleccionado.min) }}–{{ formatoEntero(periodoSeleccionado.max) }}) ·
                {{ formatoEntero(periodoSeleccionado.pctIn) }} % en rango · {{ periodoSeleccionado.low }} {{ periodoSeleccionado.low === 1 ? 'hipo' : 'hipos' }}
              } @else {
                sin mediciones
              }
              @if (periodoSeleccionado.rapidPerDay !== null) { · rápida {{ formatoNumero(periodoSeleccionado.rapidPerDay, 1) }} U }
            </p>
          } @else {
            <p class="muted small">Toca o pasa el cursor por una columna para ver su detalle.</p>
          }

          <!-- Comparación con el periodo anterior -->
          <section class="card">
            <h3>Comparación con {{ prevName() }}</h3>
            <table class="lines evo-table">
              <caption class="sr-only">Comparación con {{ prevName() }}</caption>
              <thead><tr><th scope="col">Indicador</th><th scope="col">Ahora</th><th scope="col">Antes</th><th scope="col">Cambio</th></tr></thead>
              <tbody>
                @for (tendencia of trend().comparisons; track tendencia.label) {
                  <tr>
                    <th scope="row">{{ tendencia.label }}</th>
                    <td>{{ tendencia.now }}</td>
                    <td>{{ tendencia.before }}</td>
                    <td [class.good]="tendencia.verdict === 'mejor'" [class.bad]="tendencia.verdict === 'peor'">
                      {{ tendencia.delta }}
                      @if (tendencia.verdict === 'mejor') { <span aria-label="mejora">▲</span> }
                      @if (tendencia.verdict === 'peor') { <span aria-label="empeora">▼</span> }
                    </td>
                  </tr>
                }
              </tbody>
            </table>
          </section>

          <!-- Alimentos que se repiten con subidas o bajadas -->
          @if (foodPat(); as patronesAlimentos) {
            <section class="card evo-foods">
              <h3>Alimentos y glucemia</h3>
              @if (patronesAlimentos.findings.length) {
                <ul class="food-findings">
                  @for (hallazgo of patronesAlimentos.findings; track hallazgo.outcome + hallazgo.scope + hallazgo.name) {
                    <li [class.low]="hallazgo.outcome === 'hipo'">
                      <strong>{{ hallazgo.outcome === 'hipo' ? 'Bajadas' : 'Subidas' }}</strong> · {{ hallazgo.text }}
                    </li>
                  }
                </ul>
              } @else {
                <p class="muted">
                  @if (patronesAlimentos.episodes < 8) {
                    Aún hay pocas comidas con alimentos y hora en este periodo para buscar patrones por alimento.
                  } @else {
                    Ningún alimento se repite con subidas o bajadas de glucemia de forma clara en este periodo.
                  }
                </p>
              }
              <p class="muted small">
                {{ patronesAlimentos.episodes }} comidas valoradas en {{ patronesAlimentos.days }} {{ patronesAlimentos.days === 1 ? 'día' : 'días' }}: {{ patronesAlimentos.hyper }} con glucemia por encima de 180
                y {{ patronesAlimentos.hypo }} por debajo de 70 en las 4 h siguientes@if (patronesAlimentos.usedSensor) { (con la serie continua del sensor donde se ha importado) }.
                Un alimento solo se señala si aparece al menos 4 veces, en 3 días, y sale peor que el resto de las comidas.
                @if (period() === 'semana') { En una semana suele haber pocas repeticiones: el mes y el año enseñan más. }
                Son pistas, no causas: también influyen la dosis, la cantidad, el ejercicio y la hora. Coméntalo con el equipo médico antes de cambiar nada.
              </p>
            </section>
          }

          <details class="chart-table card">
            <summary>Ver los valores en una tabla</summary>
            <table class="lines evo-table">
              <caption class="sr-only">Valores {{ perLabel() }}</caption>
              <thead>
                <tr><th scope="col">Periodo</th><th scope="col">Med.</th><th scope="col">Media</th><th scope="col">% rango</th><th scope="col">Hipos</th><th scope="col">U rápida</th></tr>
              </thead>
              <tbody>
                @for (periodo of buckets(); track periodo.key) {
                  <tr>
                    <th scope="row">{{ periodo.longLabel }}</th>
                    <td>{{ periodo.n }}</td>
                    <td>{{ formatoEntero(periodo.mean) }}</td>
                    <td>{{ periodo.n ? formatoEntero(periodo.pctIn) : '—' }}</td>
                    <td>{{ periodo.n ? periodo.low : '—' }}</td>
                    <td>{{ periodo.rapidPerDay === null ? '—' : formatoNumero(periodo.rapidPerDay, 1) }}</td>
                  </tr>
                }
              </tbody>
            </table>
          </details>

          <p class="muted small">
            Resumen informativo calculado con las mediciones registradas (no es un sensor continuo, por lo que no equivale a un informe
            de tiempo en rango). No sustituye la valoración del equipo médico.
          </p>
        }
      </div>
    }
  `,
})
export class Evolution {
  private readonly data = inject(DataService);

  readonly period = input.required<Period>();

  protected readonly ancho = ANCHO_GRAFICO;
  protected readonly margenes = MARGENES_GRAFICO;
  protected readonly altoGraficaMedias = 300;
  protected readonly altoGraficaRango = 190;
  protected readonly altoGraficaInsulina = 180;
  protected readonly formatoEntero = formatoSinDecimales;
  protected readonly formatoNumero = formatearNumero;

  protected readonly anchor = signal(fechaDeHoy());
  protected readonly loading = signal(false);
  protected readonly error = signal('');
  protected readonly indiceSeleccionado = signal<number | null>(null);
  protected readonly loaded = signal<{ cur: DayRecord[]; prev: DayRecord[]; key: string } | null>(null);
  private identificadorCarga = 0;

  constructor() {
    effect(() => {
      const periodo = this.period();
      const ancla = this.anchor();
      untracked(() => void this.load(periodo, ancla));
    });
  }

  protected unit(): string {
    return this.period() === 'semana' ? 'semana' : this.period() === 'mes' ? 'mes' : 'año';
  }
  protected perLabel(): string {
    return this.period() === 'anio' ? 'por meses' : 'por días';
  }
  protected prevName(): string {
    return this.period() === 'semana' ? 'la semana anterior' : this.period() === 'mes' ? 'el mes anterior' : 'el año anterior';
  }
  protected nowLabel(): string {
    return this.period() === 'semana' ? 'esta semana' : this.period() === 'mes' ? 'este mes' : 'este año';
  }
  protected readonly label = computed(() => periodLabel(this.period(), this.anchor()));
  protected isCurrent(): boolean {
    const rango = rangeOf(this.period(), this.anchor());
    const hoy = fechaDeHoy();
    return rango.from <= hoy && hoy <= rango.to;
  }

  protected shift(desplazamiento: number): void {
    this.indiceSeleccionado.set(null);
    this.anchor.set(shiftAnchor(this.period(), this.anchor(), desplazamiento));
  }
  protected goNow(): void {
    this.indiceSeleccionado.set(null);
    this.anchor.set(fechaDeHoy());
  }
  protected reload(): void {
    void this.load(this.period(), this.anchor());
  }

  private async load(period: Period, anchor: string): Promise<void> {
    const cargaActual = ++this.identificadorCarga;
    this.loading.set(true);
    this.error.set('');
    this.indiceSeleccionado.set(null);
    try {
      const rangoActual = rangeOf(period, anchor);
      const rangoAnterior = rangeOf(period, shiftAnchor(period, anchor, -1));
      const [registrosActuales, registrosPrevios] = await Promise.all([this.data.getRange(rangoActual.from, rangoActual.to), this.data.getRange(rangoAnterior.from, rangoAnterior.to)]);
      if (cargaActual !== this.identificadorCarga) return;
      const foods = this.data.foods();
      // para las estadísticas de raciones por día, los alimentos sin hidratos (brócoli…) no cuentan
      const clean = (days: DayRecord[]): DayRecord[] =>
        days.map((dia) => ({
          ...dia,
          meals: (dia.meals ?? []).map((comida) => ({
            ...comida,
            items: (comida.items ?? []).map((it) => (typeof it.rations === 'number' && isCarbFree(it.name, foods) ? { ...it, rations: 0 } : it)),
          })),
        }));
      this.loaded.set({ cur: clean(registrosActuales), prev: clean(registrosPrevios), key: `${period}|${anchor}` });
    } catch (error) {
      if (cargaActual !== this.identificadorCarga) return;
      this.error.set('No se han podido cargar los registros. ' + (error instanceof Error ? error.message : ''));
    } finally {
      if (cargaActual === this.identificadorCarga) this.loading.set(false);
    }
  }

  protected readonly stats = computed(() => computeStats(this.loaded()?.cur ?? []));
  protected readonly foodPat = computed(() => {
    const cargado = this.loaded();
    return cargado ? foodPatterns(cargado.cur, this.data.foods()) : null;
  });
  protected readonly trend = computed(() => buildTrend(this.period(), this.loaded()?.cur ?? [], this.loaded()?.prev ?? []));
  protected readonly buckets = computed<Bucket[]>(() => {
    const cargado = this.loaded();
    return cargado ? buildBuckets(this.period(), rangeOf(this.period(), this.anchor()), cargado.cur) : [];
  });

  protected readonly cols = computed<Col[]>(() => {
    const cubetas = this.buckets();
    const anchoColumna = (ANCHO_GRAFICO - MARGENES_GRAFICO.l - MARGENES_GRAFICO.r) / Math.max(1, cubetas.length);
    return cubetas.map((cubeta, indice) => ({ i: indice, x: MARGENES_GRAFICO.l + anchoColumna * indice + anchoColumna / 2, w: anchoColumna, b: cubeta }));
  });
  protected barW(): number {
    const columnas = this.cols();
    return Math.max(4, Math.min(34, (columnas[0]?.w ?? 20) * 0.7));
  }
  /** En el eje X de un mes solo se rotulan algunos días para que no se amontonen. */
  protected xLabel(indice: number): boolean {
    if (this.period() !== 'mes') return true;
    const cantidad = this.buckets().length;
    return indice === 0 || (indice + 1) % 5 === 0 || indice === cantidad - 1;
  }

  /* ---- gráfica 1 ---- */
  protected get ejeGlucosa(): { min: number; max: number; ticks: number[] } {
    const maximoMedido = Math.max(0, ...this.buckets().map((cubeta) => cubeta.max ?? 0));
    const max = Math.max(250, Math.ceil((maximoMedido + 15) / 50) * 50);
    const ticks: number[] = [];
    for (let marca = 50; marca <= max; marca += 50) ticks.push(marca);
    return { min: 40, max, ticks };
  }
  protected posicionYGlucosa(glucosa: number): number {
    const { min, max } = this.ejeGlucosa;
    return MARGENES_GRAFICO.t + (1 - (Math.min(Math.max(glucosa, min), max) - min) / (max - min)) * (this.altoGraficaMedias - MARGENES_GRAFICO.t - MARGENES_GRAFICO.b);
  }
  /** La línea de medias se corta donde hay días sin mediciones. */
  protected readonly line1 = computed<string[]>(() => {
    const out: string[] = [];
    let trazoActual = '';
    for (const columna of this.cols()) {
      if (columna.b.mean === null) {
        if (trazoActual) out.push(trazoActual);
        trazoActual = '';
        continue;
      }
      trazoActual += `${trazoActual ? 'L' : 'M'}${columna.x.toFixed(1)} ${this.posicionYGlucosa(columna.b.mean).toFixed(1)}`;
    }
    if (trazoActual) out.push(trazoActual);
    return out;
  });

  /* ---- gráfica 2 ---- */
  protected posicionYPorcentaje(porcentaje: number): number {
    return MARGENES_GRAFICO.t + (1 - porcentaje / 100) * (this.altoGraficaRango - MARGENES_GRAFICO.t - MARGENES_GRAFICO.b);
  }
  /** Segmentos apilados de abajo (hipos) a arriba (altas), con 2 px de separación entre ellos. */
  protected stack(columna: Col): Array<{ k: string; y: number; h: number }> {
    const parts = [
      { k: 'lo', v: columna.b.pctLow },
      { k: 'in', v: columna.b.pctIn },
      { k: 'hi', v: columna.b.pctHigh },
    ].filter((parte) => parte.v > 0);
    const out: Array<{ k: string; y: number; h: number }> = [];
    let acumulado = 0;
    for (const tramo of parts) {
      const top = this.posicionYPorcentaje(acumulado + tramo.v);
      const bottom = this.posicionYPorcentaje(acumulado);
      const gap = parts.length > 1 ? 1 : 0;
      out.push({ k: tramo.k, y: top + gap, h: Math.max(1, bottom - top - gap * 2) });
      acumulado += tramo.v;
    }
    return out;
  }

  /* ---- gráfica 3 ---- */
  protected readonly insulinMax = computed(() => Math.max(0, ...this.buckets().map((cubeta) => cubeta.rapidPerDay ?? 0)));
  protected readonly ejeInsulina = {
    ticks: computed<number[]>(() => {
      const max = this.insulinMax();
      const step = max > 40 ? 20 : max > 20 ? 10 : max > 8 ? 5 : 2;
      const out: number[] = [];
      for (let unidades = 0; unidades <= Math.ceil(max / step) * step; unidades += step) out.push(unidades);
      return out;
    }),
  };
  protected posicionYInsulina(unidades: number): number {
    const marcas = this.ejeInsulina.ticks();
    const top = marcas[marcas.length - 1] || 1;
    return MARGENES_GRAFICO.t + (1 - unidades / top) * (this.altoGraficaInsulina - MARGENES_GRAFICO.t - MARGENES_GRAFICO.b);
  }

  /* ---- detalle ---- */
  protected readonly selBucket = computed<Bucket | null>(() => {
    const indice = this.indiceSeleccionado();
    return indice === null ? null : (this.buckets()[indice] ?? null);
  });
  protected toggle(indice: number): void {
    this.indiceSeleccionado.update((seleccionActual) => (seleccionActual === indice ? null : indice));
  }
  protected describe(cubeta: Bucket): string {
    return cubeta.n ? `${cubeta.longLabel}: ${cubeta.n} mediciones, media ${formatoSinDecimales(cubeta.mean)} mg/dL, ${formatoSinDecimales(cubeta.pctIn)} % en rango` : `${cubeta.longLabel}: sin mediciones`;
  }
}
