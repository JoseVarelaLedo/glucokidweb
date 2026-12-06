import { Component, computed, input } from '@angular/core';
import { AgpBin } from '../core/agp';
import { formatearHora } from '../core/predict';

const ANCHO_GRAFICO = 640;
const ALTO_GRAFICO = 270;
const MARGENES_GRAFICO = { l: 46, r: 16, t: 12, b: 30 };

/**
 * Perfil de glucosa por hora del día (AGP): mediana, la franja donde está la mitad de las lecturas (25–75) y donde está el 90 % (5–95).
 * Se usa para el día completo y para la noche (rango horario recortado). Los tramos con pocas lecturas se dejan en blanco.
 */
@Component({
  selector: 'app-glucose-profile',
  template: `
    @if (perfil(); as grafica) {
      @if (!grafica.any) {
        <p class="muted">No hay lecturas suficientes en cada franja horaria para dibujar el perfil.</p>
      } @else {
        <svg class="gchart agp" [attr.viewBox]="'0 0 ' + ancho + ' ' + alto" role="img" [attr.aria-label]="label()">
          <rect [attr.x]="margenes.l" [attr.y]="grafica.y(grafica.yMax)" [attr.width]="ancho - margenes.l - margenes.r" [attr.height]="grafica.y(180) - grafica.y(grafica.yMax)" class="z-high" />
          <rect [attr.x]="margenes.l" [attr.y]="grafica.y(180)" [attr.width]="ancho - margenes.l - margenes.r" [attr.height]="grafica.y(70) - grafica.y(180)" class="z-range" />
          <rect [attr.x]="margenes.l" [attr.y]="grafica.y(70)" [attr.width]="ancho - margenes.l - margenes.r" [attr.height]="grafica.y(grafica.yMin) - grafica.y(70)" class="z-low" />
          @for (marca of grafica.yTicks; track marca) {
            <line [attr.x1]="margenes.l" [attr.x2]="ancho - margenes.r" [attr.y1]="grafica.y(marca)" [attr.y2]="grafica.y(marca)" class="grid" />
            <text [attr.x]="margenes.l - 6" [attr.y]="grafica.y(marca) + 4" text-anchor="end" class="axis">{{ marca }}</text>
          }
          @for (marca of grafica.xTicks; track marca) {
            <line [attr.x1]="grafica.x(marca)" [attr.x2]="grafica.x(marca)" [attr.y1]="margenes.t" [attr.y2]="alto - margenes.b" class="grid v" />
            <text [attr.x]="grafica.x(marca)" [attr.y]="alto - margenes.b + 16" text-anchor="middle" class="axis">{{ formatoHora(marca) }}</text>
          }
          <line [attr.x1]="margenes.l" [attr.x2]="ancho - margenes.r" [attr.y1]="grafica.y(70)" [attr.y2]="grafica.y(70)" class="limit low" />
          <line [attr.x1]="margenes.l" [attr.x2]="ancho - margenes.r" [attr.y1]="grafica.y(180)" [attr.y2]="grafica.y(180)" class="limit high" />
          @for (segmento of grafica.segments; track $index) {
            <path [attr.d]="segmento.outer" class="agp-outer" />
            <path [attr.d]="segmento.inner" class="agp-inner" />
            <path [attr.d]="segmento.median" class="agp-median" />
          }
        </svg>
        <div class="chart-legend">
          <span><i class="lg agp-med"></i> Mediana</span>
          <span><i class="lg agp-in"></i> Mitad de las lecturas (25–75 %)</span>
          <span><i class="lg agp-out"></i> 9 de cada 10 lecturas (5–95 %)</span>
        </div>
        <details class="chart-table">
          <summary>Ver los valores en una tabla</summary>
          <table class="lines">
            <caption class="sr-only">Perfil de glucosa por franja horaria</caption>
            <thead>
              <tr><th scope="col">Hora</th><th scope="col">Lecturas</th><th scope="col">5 %</th><th scope="col">25 %</th><th scope="col">Mediana</th><th scope="col">75 %</th><th scope="col">95 %</th></tr>
            </thead>
            <tbody>
              @for (fila of grafica.rows; track fila.t) {
                <tr>
                  <td>{{ formatoHora(fila.t) }}</td><td>{{ fila.n }}</td>
                  @if (fila.ok) {
                    <td>{{ redondear(fila.p5) }}</td><td>{{ redondear(fila.p25) }}</td><td>{{ redondear(fila.p50) }}</td><td>{{ redondear(fila.p75) }}</td><td>{{ redondear(fila.p95) }}</td>
                  } @else {
                    <td colspan="5" class="muted">pocas lecturas</td>
                  }
                </tr>
              }
            </tbody>
          </table>
        </details>
      }
    }
  `,
})
export class GlucoseProfile {
  readonly bins = input.required<AgpBin[]>();
  /** Tramo horario que se dibuja (min del día). */
  readonly from = input(0);
  readonly to = input(1440);
  /** Texto para lectores de pantalla. */
  readonly label = input('Perfil de glucosa por hora del día');

  protected readonly ancho = ANCHO_GRAFICO;
  protected readonly alto = ALTO_GRAFICO;
  protected readonly margenes = MARGENES_GRAFICO;
  protected readonly formatoHora = formatearHora;
  protected readonly redondear = (valor: number): number => Math.round(valor);

  protected readonly perfil = computed(() => {
    const minutoInicio = this.from();
    const minutoFin = this.to();
    const all = this.bins().filter((franja) => franja.t >= minutoInicio && franja.t < minutoFin);
    const rows = all.map((franja) => ({ ...franja, ok: Number.isFinite(franja.p50) }));
    const valid = rows.filter((franja) => franja.ok);
    const any = valid.length > 1;
    const glucosaMaxima = valid.length ? Math.max(...valid.map((franja) => franja.p95)) : 250;
    const glucosaMinima = valid.length ? Math.min(...valid.map((franja) => franja.p5)) : 70;
    const yMax = Math.max(250, Math.ceil((glucosaMaxima + 10) / 50) * 50);
    const yMin = glucosaMinima < 50 ? 20 : 40;
    const posicionX = (minuto: number) => MARGENES_GRAFICO.l + ((minuto - minutoInicio) / (minutoFin - minutoInicio)) * (ANCHO_GRAFICO - MARGENES_GRAFICO.l - MARGENES_GRAFICO.r);
    const posicionY = (glucosa: number) => MARGENES_GRAFICO.t + (1 - (Math.min(Math.max(glucosa, yMin), yMax) - yMin) / (yMax - yMin)) * (ALTO_GRAFICO - MARGENES_GRAFICO.t - MARGENES_GRAFICO.b);

    const span = minutoFin - minutoInicio;
    const step = span <= 480 ? 60 : span <= 900 ? 120 : 180;
    const xTicks: number[] = [];
    for (let minuto = Math.ceil(minutoInicio / step) * step; minuto <= minutoFin; minuto += step) xTicks.push(minuto);
    const yTicks: number[] = [];
    for (let glucosa = yMin === 20 ? 50 : 50; glucosa <= yMax; glucosa += 50) yTicks.push(glucosa);

    // tramos continuos de franjas con datos; cada franja se dibuja en su punto medio
    const binSize = all.length > 1 ? all[1].t - all[0].t : 30;
    const groups: Array<typeof rows> = [];
    let tramoActual: typeof rows = [];
    for (const franja of rows) {
      if (franja.ok) tramoActual.push(franja);
      else if (tramoActual.length) (groups.push(tramoActual), (tramoActual = []));
    }
    if (tramoActual.length) groups.push(tramoActual);
    const poly = (tramo: typeof rows, percentilSuperior: 'p95' | 'p75', down: 'p5' | 'p25'): string =>
      tramo.map((franja, indice) => `${indice ? 'L' : 'M'}${posicionX(franja.t + binSize / 2).toFixed(1)} ${posicionY(franja[percentilSuperior]).toFixed(1)}`).join('') +
      [...tramo].reverse().map((franja) => `L${posicionX(franja.t + binSize / 2).toFixed(1)} ${posicionY(franja[down]).toFixed(1)}`).join('') +
      'Z';
    const segments = groups
      .filter((tramo) => tramo.length > 1)
      .map((tramo) => ({
        outer: poly(tramo, 'p95', 'p5'),
        inner: poly(tramo, 'p75', 'p25'),
        median: tramo.map((franja, indice) => `${indice ? 'L' : 'M'}${posicionX(franja.t + binSize / 2).toFixed(1)} ${posicionY(franja.p50).toFixed(1)}`).join(' '),
      }));
    return { any, x: posicionX, y: posicionY, yMin, yMax, xTicks, yTicks, segments, rows };
  });
}
