import { Component, computed, inject, signal } from '@angular/core';
import { AnalysisService } from '../core/analysis.service';
import { HYPO_PARTS, buildReport, lastSensorDate } from '../core/agp';
import { AuthService } from '../core/auth.service';
import { CalibrationService } from '../core/calibration.service';
import { DataService } from '../core/data.service';
import { analyzeNights } from '../core/overnight';
import { Metric } from '../core/predictor-eval';
import { formatearHora } from '../core/predict';
import { addDays, formatearNumero, fechaDeHoy } from '../core/util';
import { GlucoseProfile } from './glucose-profile';

type Sub = 'resumen' | 'noche' | 'prevision';

const formatoDiaMesAnio = (fecha: string): string => `${fecha.slice(8, 10)}/${fecha.slice(5, 7)}/${fecha.slice(0, 4)}`;

/**
 * Informe para llevar a la consulta: tiempo en rango, media, GMI, variabilidad, perfil por horas, noches y ayunas, y cuánto se parece
 * la previsión a lo medido. Todo sale de la serie continua del sensor (CSV importado) y es informativo: no cambia ninguna dosis ni
 * ningún cálculo, y no sustituye la valoración del equipo médico. «Imprimir» permite guardarlo como PDF.
 */
@Component({
  selector: 'app-report',
  imports: [GlucoseProfile],
  template: `
    <section class="card report" aria-label="Informe para la consulta">
      <h3>Informe para la consulta</h3>
      <p class="print-only rep-print-head">
        {{ childName() }} · informe generado el {{ formatoFecha(today) }}
        @if (ultimaFechaSensor(); as fechaSensor) { · datos del sensor hasta el {{ formatoFecha(fechaSensor) }} }
      </p>

      <div class="rep-controls no-print">
        <div class="rep-periods" role="group" aria-label="Periodo del informe">
          @for (periodo of periods; track periodo) {
            <button type="button" class="chip-btn" [class.on]="days() === periodo" [attr.aria-pressed]="days() === periodo" (click)="days.set(periodo)">{{ periodo }} días</button>
          }
        </div>
        <div class="row gap">
          <button type="button" class="btn small ghost" [disabled]="calib.loading()" (click)="refresh()">{{ calib.loading() ? 'Cargando…' : 'Actualizar datos' }}</button>
          <button type="button" class="btn small primary" [disabled]="!informe().summary" (click)="print()">Imprimir / guardar PDF</button>
        </div>
      </div>
      <p class="muted small no-print">
        Se calcula con los últimos 180 días guardados, cargados una vez por sesión: si acabas de importar o corregir algo, pulsa «Actualizar datos».
      </p>

      @if (calib.error()) {
        <p class="error" role="alert">{{ calib.error() }}</p>
      }

      <div class="view-sub no-print" role="tablist" aria-label="Apartados del informe">
        @for (seccion of secciones; track seccion.key) {
          <button type="button" role="tab" [attr.aria-selected]="seccionActiva() === seccion.key" [class.on]="seccionActiva() === seccion.key" (click)="seccionActiva.set(seccion.key)">{{ seccion.label }}</button>
        }
      </div>
    </section>

    @if (calib.loading() && !hasHistory()) {
      <p class="muted" role="status">Cargando los registros…</p>
    } @else {
      <!-- ============================ RESUMEN ============================ -->
      <section class="card rep-sec" [class.on]="seccionActiva() === 'resumen'" aria-label="Resumen de glucosa">
        <h4>Resumen de glucosa</h4>
        @if (informe(); as informeActual) {
          @if (!informeActual.summary) {
            <p class="muted">{{ informeActual.notes[0] }}</p>
          } @else {
            @let resumen = informeActual.summary;
            <p class="muted small">
              Del {{ formatoFecha(resumen.from) }} al {{ formatoFecha(resumen.to) }} · {{ resumen.daysWithData }} de {{ resumen.nDays }} días con datos ·
              {{ formatoNumero(resumen.readings, 0) }} lecturas del sensor · datos del {{ formatoNumero(resumen.coverage * 100, 0) }} % del periodo.
            </p>
            @for (nota of informeActual.notes; track $index) {
              <p class="rec atencion"><span class="rec-ic" aria-hidden="true">!</span> {{ nota }}</p>
            }

            <dl class="summary tight rep-tiles">
              <div><dt>Glucosa media</dt><dd>{{ formatoNumero(resumen.mean, 0) }} mg/dL</dd></div>
              <div><dt>GMI (A1c estimada)</dt><dd>{{ formatoNumero(resumen.gmi, 1) }} %</dd></div>
              <div><dt>Variabilidad (CV)</dt><dd>{{ formatoNumero(resumen.cv, 0) }} %</dd></div>
              <div><dt>Desviación típica</dt><dd>{{ formatoNumero(resumen.sd, 0) }} mg/dL</dd></div>
              <div><dt>Mínimo · máximo</dt><dd>{{ resumen.min }} · {{ resumen.max }}</dd></div>
            </dl>

            <h5>Tiempo en cada tramo</h5>
            <div class="tir-bar" role="img" [attr.aria-label]="tirLabel()">
              <span class="seg vlow" [style.flex-grow]="resumen.tir.vlow" [title]="'Menos de 54: ' + formatoNumero(resumen.tir.vlow, 1) + ' %'"></span>
              <span class="seg low" [style.flex-grow]="resumen.tir.low" [title]="'54–69: ' + formatoNumero(resumen.tir.low, 1) + ' %'"></span>
              <span class="seg range" [style.flex-grow]="resumen.tir.range" [title]="'70–180: ' + formatoNumero(resumen.tir.range, 1) + ' %'"></span>
              <span class="seg high" [style.flex-grow]="resumen.tir.high" [title]="'181–250: ' + formatoNumero(resumen.tir.high, 1) + ' %'"></span>
              <span class="seg vhigh" [style.flex-grow]="resumen.tir.vhigh" [title]="'Más de 250: ' + formatoNumero(resumen.tir.vhigh, 1) + ' %'"></span>
            </div>
            <p class="tir-key small muted">
              <span><i class="k vlow"></i> &lt; 54</span><span><i class="k low"></i> 54–69</span><span><i class="k range"></i> 70–180</span>
              <span><i class="k high"></i> 181–250</span><span><i class="k vhigh"></i> &gt; 250</span>
            </p>
            <table class="lines rep-table">
              <caption class="sr-only">Tiempo en rango frente a los objetivos del consenso internacional</caption>
              <thead><tr><th scope="col">Tramo</th><th scope="col">Tiempo</th><th scope="col">Objetivo</th><th scope="col">Estado</th></tr></thead>
              <tbody>
                @for (objetivo of informeActual.targets; track objetivo.key) {
                  <tr>
                    <th scope="row">{{ objetivo.label }}</th><td>{{ objetivo.value }}</td><td>{{ objetivo.goal }}</td>
                    <td [class.t-ok]="objetivo.ok" [class.t-out]="objetivo.ok === false">{{ objetivo.ok ? 'Dentro' : 'Fuera' }}</td>
                  </tr>
                }
              </tbody>
            </table>
            <p class="muted small">
              Objetivos generales del consenso internacional sobre monitorización continua. Los objetivos de cada niño los marca su equipo médico.
            </p>

            @if (informeActual.hypos; as hipos) {
              <h5>Hipoglucemias (al menos 15 min por debajo de 70)</h5>
              @if (!hipos.events) {
                <p>No hay episodios en este periodo.</p>
              } @else {
                <p>
                  <strong>{{ hipos.events }}</strong> {{ hipos.events === 1 ? 'episodio' : 'episodios' }}
                  @if (hipos.severe) { ({{ hipos.severe }} por debajo de 54) }
                  · duración media {{ formatoNumero(hipos.meanMin, 0) }} min · el más largo {{ formatoNumero(hipos.longest, 0) }} min.
                </p>
                <ul class="sensor-facts">
                  @for (parteHipo of hypoParts; track parteHipo; let indiceParte = $index) {
                    @if (hipos.byPart[indiceParte]) { <li>{{ parteHipo }}: {{ hipos.byPart[indiceParte] }}</li> }
                  }
                </ul>
              }
            }

            <h5>Perfil por horas del día</h5>
            <p class="muted small">Todos los días del periodo superpuestos: la línea es la mediana y la franja oscura, donde estuvo la mitad de las lecturas.</p>
            <app-glucose-profile [bins]="informeActual.agp" label="Perfil ambulatorio de glucosa: mediana y franjas por hora del día" />

            @if (informeActual.weeks.length) {
              <h5>Por semanas</h5>
              <table class="lines rep-table">
                <caption class="sr-only">Comparación por semanas</caption>
                <thead><tr><th scope="col">Semana</th><th scope="col">Media</th><th scope="col">En rango</th><th scope="col">&lt; 70</th><th scope="col">&gt; 180</th><th scope="col">CV</th><th scope="col">Datos</th></tr></thead>
                <tbody>
                  @for (semana of informeActual.weeks; track semana.from) {
                    <tr>
                      <th scope="row">{{ formatoFecha(semana.from).slice(0, 5) }}–{{ formatoFecha(semana.to).slice(0, 5) }}</th>
                      @if (semana.summary; as resumenSemana) {
                        <td>{{ formatoNumero(resumenSemana.mean, 0) }}</td><td>{{ formatoNumero(resumenSemana.tir.range, 0) }} %</td><td>{{ formatoNumero(resumenSemana.tir.below, 1) }} %</td><td>{{ formatoNumero(resumenSemana.tir.above, 0) }} %</td><td>{{ formatoNumero(resumenSemana.cv, 0) }} %</td>
                        <td>{{ formatoNumero(resumenSemana.coverage * 100, 0) }} %</td>
                      } @else {
                        <td colspan="6" class="muted">sin datos</td>
                      }
                    </tr>
                  }
                </tbody>
              </table>
            }
          }
        }
      </section>

      <!-- ====================== NOCHE Y AYUNAS ====================== -->
      <section class="card rep-sec" [class.on]="seccionActiva() === 'noche'" aria-label="Noche y ayunas">
        <h4>Noche y ayunas</h4>
        @if (night(); as noche) {
          <p class="muted small">
            Se miran las noches sin comida ni insulina rápida activa (entre las 00:00 y las 06:00, o hasta la primera comida o dosis del día), descontando lo que aún pudiera
            quedar de la cena o de la última rápida de la tarde anterior. Son observaciones para comentar con el equipo médico: no indican qué dosis cambiar.
          </p>
          @for (hallazgo of noche.findings; track $index) {
            <p class="rec" [class]="'rec ' + hallazgo.level"><span class="rec-ic" aria-hidden="true">{{ hallazgo.level === 'info' ? 'i' : hallazgo.level === 'alerta' ? '⚠' : '!' }}</span> {{ hallazgo.text }}</p>
          }
          @if (noche.nights.length) {
            <dl class="summary tight rep-tiles">
              <div><dt>Noches valoradas</dt><dd>{{ noche.nights.length }}</dd></div>
              <div><dt>Suben · bajan · estables</dt><dd>{{ noche.rising }} · {{ noche.falling }} · {{ noche.stable }}</dd></div>
              <div><dt>Noches con hipoglucemia</dt><dd>{{ noche.hypoNights }}</dd></div>
              <div><dt>Cambio mediano</dt><dd>{{ noche.medianChange === null ? '–' : (noche.medianChange > 0 ? '+' : '') + formatoNumero(noche.medianChange, 0) }} mg/dL</dd></div>
              @if (noche.fasting; as ayuno) {
                <div><dt>Ayunas (mediana)</dt><dd>{{ formatoNumero(ayuno.median, 0) }} mg/dL</dd></div>
              }
            </dl>
            <h5>Perfil de las noches valoradas</h5>
            <app-glucose-profile [bins]="noche.profile" [from]="0" [to]="360" label="Perfil nocturno de glucosa de las noches valoradas" />
            <details class="chart-table">
              <summary>Ver noche por noche ({{ noche.nights.length }})</summary>
              <table class="lines rep-table">
                <caption class="sr-only">Noches valoradas</caption>
                <thead><tr><th scope="col">Noche</th><th scope="col">Ventana</th><th scope="col">Inicio → final</th><th scope="col">Mín.</th><th scope="col">Máx.</th><th scope="col">&lt; 70</th><th scope="col">Ayunas</th></tr></thead>
                <tbody>
                  @for (noche of noche.nights; track noche.date) {
                    <tr>
                      <th scope="row">{{ formatoFecha(noche.date).slice(0, 5) }}</th>
                      <td>{{ formatoHora(noche.start) }}–{{ formatoHora(noche.end) }}</td>
                      <td>{{ formatoNumero(noche.startG, 0) }} → {{ formatoNumero(noche.endG, 0) }}</td>
                      <td>{{ noche.min }}</td><td>{{ noche.max }}</td>
                      <td>{{ noche.hypo ? 'Sí' : 'No' }}</td>
                      <td>{{ noche.fasting === null ? '–' : formatoNumero(noche.fasting, 0) }}</td>
                    </tr>
                  }
                </tbody>
              </table>
            </details>
          }
          @if (noche.skipped.length) {
            <details class="chart-table">
              <summary>Noches no valoradas ({{ noche.skipped.length }})</summary>
              <ul class="sensor-facts">
                @for (nocheOmitida of noche.skipped; track nocheOmitida.date) { <li>{{ formatoFecha(nocheOmitida.date).slice(0, 5) }}: {{ nocheOmitida.reason }}</li> }
              </ul>
            </details>
          }
        }
      </section>

      <!-- ====================== PRECISIÓN DE LA PREVISIÓN ====================== -->
      <section class="card rep-sec" [class.on]="seccionActiva() === 'prevision'" aria-label="Precisión de la previsión">
        <h4>Precisión de la previsión</h4>
        @if (evaluacion(); as evaluacionActual) {
          <p class="muted small">
            Compara la curva prevista de cada comida con lo que midió después el sensor (o, si ese día no hay serie, las mediciones anotadas). Solo es una observación:
            no cambia la previsión ni la calculadora de dosis. Se usan los ajustes actuales y lo que se anotó de hidratos y dosis.
          </p>
          @for (nota of evaluacionActual.notes; track $index) {
            <p class="rec info"><span class="rec-ic" aria-hidden="true">i</span> {{ nota }}</p>
          }
          @if (evaluacionActual.records) {
            <p class="muted small">
              {{ evaluacionActual.meals }} {{ evaluacionActual.meals === 1 ? 'comida' : 'comidas' }} de {{ evaluacionActual.days }} {{ evaluacionActual.days === 1 ? 'día' : 'días' }} · {{ formatoNumero(evaluacionActual.records, 0) }} comparaciones ·
              {{ formatoNumero(evaluacionActual.sensorShare * 100, 0) }} % con el sensor continuo.
            </p>
            <table class="lines rep-table">
              <caption class="sr-only">Error de la previsión según el tiempo desde la comida</caption>
              <thead>
                <tr><th scope="col">A las…</th><th scope="col">Comparaciones</th><th scope="col">Error medio</th><th scope="col">Real − previsto</th><th scope="col">A ≤ 30 mg/dL</th><th scope="col">Mejora a «sigue igual»</th></tr>
              </thead>
              <tbody>
                @for (horizonte of evaluacionActual.horizons; track horizonte.minutes) {
                  <tr>
                    <th scope="row">{{ horizonte.minutes / 60 }} h</th>
                    @if (horizonte.m; as metrica) {
                      <td>{{ metrica.n }}</td><td>{{ formatoNumero(metrica.mae, 0) }} mg/dL</td><td>{{ metrica.bias > 0 ? '+' : '' }}{{ formatoNumero(metrica.bias, 0) }}</td><td>{{ formatoNumero(metrica.near * 100, 0) }} %</td>
                      <td>{{ metrica.skill === null ? '–' : formatoNumero(metrica.skill * 100, 0) + ' %' }}</td>
                    } @else {
                      <td colspan="5" class="muted">sin datos</td>
                    }
                  </tr>
                }
              </tbody>
            </table>

            @if (evaluacionActual.byMeal.length) {
              <h5>Por comida (error medio · comparaciones)</h5>
              <table class="lines rep-table">
                <caption class="sr-only">Error de la previsión por comida</caption>
                <thead><tr><th scope="col">Comida</th>@for (horizonte of evaluacionActual.horizons; track horizonte.minutes) { <th scope="col">{{ horizonte.minutes / 60 }} h</th> }</tr></thead>
                <tbody>
                  @for (grupo of evaluacionActual.byMeal; track grupo.label) {
                    <tr><th scope="row">{{ grupo.label }}</th>@for (celda of grupo.cells; track $index) { <td>{{ cell(celda) }}</td> }</tr>
                  }
                </tbody>
              </table>
            }
            @if (evaluacionActual.byPart.length) {
              <h5>Por hora del día (error medio · comparaciones)</h5>
              <table class="lines rep-table">
                <caption class="sr-only">Error de la previsión según la hora de la comida</caption>
                <thead><tr><th scope="col">Comida entre…</th>@for (horizonte of evaluacionActual.horizons; track horizonte.minutes) { <th scope="col">{{ horizonte.minutes / 60 }} h</th> }</tr></thead>
                <tbody>
                  @for (grupo of evaluacionActual.byPart; track grupo.label) {
                    <tr><th scope="row">{{ grupo.label }}</th>@for (celda of grupo.cells; track $index) { <td>{{ cell(celda) }}</td> }</tr>
                  }
                </tbody>
              </table>
            }
          }
        }
        @if (bands(); as bandas) {
          <h5>Banda de incertidumbre</h5>
          @if (!bandas.ready) {
            <p>Aún no hay banda: hay {{ bandas.have }} comparaciones a las 2 h y hacen falta {{ bandas.needed }}.</p>
          } @else {
            <p>
              A las 2 h de la comida, el 80 % de los casos reales cayó en un margen de <strong>{{ formatoNumero(bandas.width120, 0) }} mg/dL</strong> alrededor de la curva prevista
              ({{ bandas.have }} comparaciones).
              @if (bandas.wide) { <strong>La previsión es poco informativa: es mejor mirarla solo como una idea general.</strong> }
            </p>
            @if (bandas.coverage; as cobertura) {
              <p class="muted small">
                Comprobación hacia delante: con la banda calculada solo con días anteriores, lo real cayó dentro el {{ formatoNumero(cobertura.rate * 100, 0) }} % de las {{ formatoNumero(cobertura.n, 0) }} veces (lo ideal es cerca del 80 %).
              </p>
            }
          }
        }
      </section>

      <p class="muted small rep-disclaimer">
        GlucoKid no es un producto sanitario. Este informe es una ayuda para ordenar los datos y llevarlos a la consulta; las decisiones sobre dosis y objetivos
        las toma el equipo médico.
      </p>
    }
  `,
})
export class ReportPanel {
  protected readonly calib = inject(CalibrationService);
  private readonly analysis = inject(AnalysisService);
  private readonly data = inject(DataService);
  private readonly auth = inject(AuthService);

  protected readonly today = fechaDeHoy();
  protected readonly periods = [7, 14, 30, 90] as const;
  protected readonly days = signal<number>(14);
  protected readonly seccionActiva = signal<Sub>('resumen');
  protected readonly secciones: ReadonlyArray<{ key: Sub; label: string }> = [
    { key: 'resumen', label: 'Resumen' },
    { key: 'noche', label: 'Noche y ayunas' },
    { key: 'prevision', label: 'Previsión' },
  ];
  protected readonly formatoNumero = formatearNumero;
  protected readonly formatoHora = formatearHora;
  protected readonly formatoFecha = formatoDiaMesAnio;
  protected readonly hypoParts = HYPO_PARTS;

  protected readonly hasHistory = computed(() => this.calib.history().length > 0);
  protected readonly childName = computed(() => this.auth.childName(this.data.viewUid()));
  /** Último día con lecturas del sensor: el informe termina ahí (no en «hoy», que puede estar sin importar). */
  protected readonly ultimaFechaSensor = computed(() => lastSensorDate(this.calib.history()));
  private readonly fechaFinal = computed(() => this.ultimaFechaSensor() ?? this.today);

  protected readonly informe = computed(() => buildReport(this.calib.history(), this.fechaFinal(), this.days()));
  protected readonly night = computed(() => {
    const historial = this.calib.history();
    return historial.length ? analyzeNights(historial, addDays(this.fechaFinal(), -(this.days() - 1)), this.fechaFinal(), this.data.settings(), this.data.foods()) : null;
  });
  protected readonly evaluacion = computed(() => this.analysis.evaluation());
  protected readonly bands = computed(() => this.analysis.bands());

  constructor() {
    void this.analysis.ensure();
  }

  protected refresh(): void {
    void this.calib.reload();
  }

  protected print(): void {
    window.print();
  }

  protected tirLabel(): string {
    const resumen = this.informe().summary;
    return resumen
      ? `Tiempo por debajo de 54: ${formatearNumero(resumen.tir.vlow, 1)} %; entre 54 y 69: ${formatearNumero(resumen.tir.low, 1)} %; en rango 70 a 180: ${formatearNumero(resumen.tir.range, 1)} %; entre 181 y 250: ${formatearNumero(resumen.tir.high, 1)} %; por encima de 250: ${formatearNumero(resumen.tir.vhigh, 1)} %`
      : '';
  }

  protected cell(metrica: Metric | null): string {
    if (!metrica) return '–';
    return metrica.enough ? `${Math.round(metrica.mae)} mg/dL · ${metrica.n}` : `pocos datos (${metrica.n})`;
  }
}
