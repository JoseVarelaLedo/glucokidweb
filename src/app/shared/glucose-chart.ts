import { Component, computed, input, signal } from '@angular/core';
import { classify } from '../core/glucose';
import { BAND_LO, BAND_HI, BandModel, bandFor } from '../core/predictor-eval';
import { seriesPoints, seriesStats } from '../core/libre-import';
import { DayAnalysis, MeasuredPoint, formatearHora } from '../core/predict';
import { formatearNumero } from '../core/util';

const ANCHO_GRAFICO = 640;
const ALTO_GRAFICO = 340;
const MARGENES_GRAFICO = { l: 46, r: 24, t: 18, b: 34 };

interface Tick {
  pos: number;
  label: string;
}
interface Dot {
  x: number;
  y: number;
  color: string;
  shape: 'circle' | 'diamond' | 'triangle';
  p: MeasuredPoint;
  index: number;
}

const CLS_COLOR: Record<string, string> = {
  hipo: 'var(--c-hipo)',
  tendHipo: 'var(--c-tendhipo)',
  estable: 'var(--c-estable)',
  tendHiper: 'var(--c-tendhiper)',
  hiper: 'var(--c-hiper)',
  enRango: 'var(--c-rango)',
  alta: 'var(--c-alta)',
};

const KIND_LABEL: Record<MeasuredPoint['kind'], string> = {
  before: 'Antes de comer',
  after: 'Al terminar',
  monitor: 'Sensor (anotado)',
  capilar: 'Capilar',
  ejercicio: 'Ejercicio',
};

/** Elementos que se pueden ocultar (el sensor continuo y las dosis no). */
type ChartLayer = 'medido' | 'previsto' | 'monitor' | 'capilar' | 'ejercicio';

interface ScrubView {
  x: number;
  y: number;
  bx: number;
  by: number;
  g: number;
  time: string;
  color: string;
}

interface ChartView {
  x: (minuto: number) => number;
  y: (glucosa: number) => number;
  scrub: Array<{ t: number; g: number }>;
  t0: number;
  t1: number;
}

/** Índice del punto más cercano a t en una lista ordenada por t (-1 si está vacía). */
function nearest(puntos: ReadonlyArray<{ t: number }>, minuto: number): number {
  if (!puntos.length) return -1;
  let indiceInferior = 0;
  let indiceSuperior = puntos.length - 1;
  while (indiceInferior < indiceSuperior) {
    const indiceMedio = (indiceInferior + indiceSuperior) >> 1;
    if (puntos[indiceMedio].t < minuto) indiceInferior = indiceMedio + 1;
    else indiceSuperior = indiceMedio;
  }
  return indiceInferior > 0 && Math.abs(puntos[indiceInferior - 1].t - minuto) <= Math.abs(puntos[indiceInferior].t - minuto) ? indiceInferior - 1 : indiceInferior;
}

@Component({
  selector: 'app-glucose-chart',
  template: `
    @if (vista(); as grafica) {
      @if (!grafica.hasData) {
        <p class="muted">Todavía no hay mediciones con hora para dibujar la curva.</p>
      } @else {
        <svg
          class="gchart"
          [class.scrubbable]="grafica.scrub.length > 0"
          [attr.viewBox]="'0 0 ' + ancho + ' ' + alto"
          [attr.role]="grafica.scrub.length ? 'group' : 'img'"
          [attr.tabindex]="grafica.scrub.length ? 0 : null"
          aria-label="Curva de glucemia del día con las mediciones, las dosis y la evolución prevista"
          (pointerdown)="onPointer($event, grafica)"
          (pointermove)="onPointer($event, grafica)"
          (pointerleave)="onLeave($event)"
          (keydown)="onKey($event, grafica)"
        >
          <!-- zonas -->
          <rect [attr.x]="margenes.l" [attr.y]="grafica.y(grafica.yMax)" [attr.width]="ancho - margenes.l - margenes.r" [attr.height]="grafica.y(180) - grafica.y(grafica.yMax)" class="z-high" />
          <rect [attr.x]="margenes.l" [attr.y]="grafica.y(180)" [attr.width]="ancho - margenes.l - margenes.r" [attr.height]="grafica.y(70) - grafica.y(180)" class="z-range" />
          <rect [attr.x]="margenes.l" [attr.y]="grafica.y(70)" [attr.width]="ancho - margenes.l - margenes.r" [attr.height]="grafica.y(grafica.yMin) - grafica.y(70)" class="z-low" />

          <!-- rejilla y ejes -->
          @for (marca of grafica.yTicks; track marca.pos) {
            <line [attr.x1]="margenes.l" [attr.x2]="ancho - margenes.r" [attr.y1]="grafica.y(marca.pos)" [attr.y2]="grafica.y(marca.pos)" class="grid" />
            <text [attr.x]="margenes.l - 6" [attr.y]="grafica.y(marca.pos) + 4" text-anchor="end" class="axis">{{ marca.label }}</text>
          }
          @for (marca of grafica.xTicks; track marca.pos) {
            <line [attr.x1]="grafica.x(marca.pos)" [attr.x2]="grafica.x(marca.pos)" [attr.y1]="margenes.t" [attr.y2]="alto - margenes.b" class="grid v" />
            <text [attr.x]="grafica.x(marca.pos)" [attr.y]="alto - margenes.b + 16" text-anchor="middle" class="axis">{{ marca.label }}</text>
          }
          <line [attr.x1]="margenes.l" [attr.x2]="ancho - margenes.r" [attr.y1]="grafica.y(70)" [attr.y2]="grafica.y(70)" class="limit low" />
          <line [attr.x1]="margenes.l" [attr.x2]="ancho - margenes.r" [attr.y1]="grafica.y(180)" [attr.y2]="grafica.y(180)" class="limit high" />

          <!-- dosis -->
          @for (dosis of grafica.doses; track $index) {
            <line [attr.x1]="dosis.x" [attr.x2]="dosis.x" [attr.y1]="margenes.t" [attr.y2]="alto - margenes.b" class="dose-line" />
            <text [attr.x]="dosis.x + 3" [attr.y]="margenes.t + 10 + dosis.row * 11" class="dose-label">{{ dosis.text }}</text>
          }

          @if (show('previsto')) {
            <!-- bandas de incertidumbre (donde cayó el 80 % de los casos parecidos) -->
            @for (curva of grafica.curves; track curva.name) {
              @if (curva.band) {
                <path [attr.d]="curva.band" class="pred-band" />
              }
            }

            <!-- curvas previstas -->
            @for (curva of grafica.curves; track curva.name) {
              <path [attr.d]="curva.d" class="pred" />
            }
          }

          <!-- sensor continuo (importado del CSV del sensor) -->
          @for (segmento of grafica.sensorPaths; track $index) {
            <path [attr.d]="segmento" class="sensor-line" />
          }

          <!-- medido -->
          @if (show('medido')) {
            <path [attr.d]="grafica.line" class="measured" />
          }
          @for (punto of grafica.dots; track punto.index) {
           @if (showKind(punto.p.kind)) {
            @switch (punto.shape) {
              @case ('diamond') {
                <rect
                  [attr.x]="punto.x - 5" [attr.y]="punto.y - 5" width="10" height="10"
                  [attr.transform]="'rotate(45 ' + punto.x + ' ' + punto.y + ')'"
                  [attr.fill]="punto.color" class="dot" (click)="pick(punto.index)"
                />
              }
              @case ('triangle') {
                <path [attr.d]="'M' + punto.x + ' ' + (punto.y - 6) + 'L' + (punto.x + 6) + ' ' + (punto.y + 5) + 'L' + (punto.x - 6) + ' ' + (punto.y + 5) + 'Z'" [attr.fill]="punto.color" class="dot" (click)="pick(punto.index)" />
              }
              @default {
                <circle [attr.cx]="punto.x" [attr.cy]="punto.y" r="5.5" [attr.fill]="punto.color" class="dot" (click)="pick(punto.index)" />
              }
            }
           }
          }

          <!-- punto que recorre la curva -->
          @if (scrubAt(grafica); as cursor) {
            <line [attr.x1]="cursor.x" [attr.x2]="cursor.x" [attr.y1]="margenes.t" [attr.y2]="alto - margenes.b" class="scrub-line" />
            <circle [attr.cx]="cursor.x" [attr.cy]="cursor.y" r="7" [attr.fill]="cursor.color" class="scrub-dot" />
            <g [attr.transform]="'translate(' + cursor.bx + ' ' + cursor.by + ')'" class="scrub-tip">
              <rect width="150" height="46" rx="8" />
              <text x="75" y="19" text-anchor="middle" class="scrub-time">{{ cursor.time }}</text>
              <text x="75" y="39" text-anchor="middle" class="scrub-val">{{ cursor.g }} mg/dL</text>
            </g>
          }
        </svg>

        @if (grafica.scrub.length) {
          <p class="muted small scrub-hint" [attr.aria-live]="'polite'">
            @if (scrubAt(grafica); as cursor) {
              <strong>{{ cursor.time }}</strong> · {{ cursor.g }} mg/dL · sensor
            } @else {
              Desliza el dedo o el ratón por la gráfica (o usa las flechas del teclado) para ver la hora y el valor.
            }
          </p>
        }

        <div class="chart-legend">
          @if (grafica.sensorPaths.length) {
            <span><i class="lg sensor"></i> Sensor continuo</span>
          }
          <button type="button" class="lg-toggle" [class.off]="!show('medido')" [attr.aria-pressed]="show('medido')" (click)="toggle('medido')"><i class="lg line"></i> Medido</button>
          <button type="button" class="lg-toggle" [class.off]="!show('previsto')" [attr.aria-pressed]="show('previsto')" (click)="toggle('previsto')"><i class="lg dash"></i> Previsto</button>
          @if (grafica.hasBand && show('previsto')) {
            <span><i class="lg band"></i> Banda: donde cayó el 80 % de casos parecidos</span>
          }
          <button type="button" class="lg-toggle" [class.off]="!show('monitor')" [attr.aria-pressed]="show('monitor')" (click)="toggle('monitor')"><i class="lg dot"></i> Sensor / comida</button>
          <button type="button" class="lg-toggle" [class.off]="!show('capilar')" [attr.aria-pressed]="show('capilar')" (click)="toggle('capilar')"><i class="lg dia"></i> Capilar</button>
          <button type="button" class="lg-toggle" [class.off]="!show('ejercicio')" [attr.aria-pressed]="show('ejercicio')" (click)="toggle('ejercicio')"><i class="lg tri"></i> Ejercicio</button>
          <span><i class="lg dose"></i> Dosis</span>
        </div>
        @if (hidden().size) {
          <p class="muted small">
            Hay elementos ocultos (solo en pantalla; no cambia ningún dato). El sensor continuo y las dosis siempre se ven.
            <button type="button" class="btn ghost small" (click)="showAll()">Mostrar todo</button>
          </p>
        }

        @if (show('previsto') && bandNote(grafica); as notaBanda) {
          <p class="small band-note" [class.band-warn]="notaBanda.warn" role="status">{{ notaBanda.text }}</p>
        }

        @if (stats(); as estadisticas) {
          <p class="muted small sensor-stats">
            Sensor: {{ estadisticas.n }} lecturas · media {{ formatoNumero(estadisticas.mean, 0) }} mg/dL · de {{ estadisticas.min }} a {{ estadisticas.max }} ·
            {{ formatoNumero(estadisticas.inRange, 0) }} % en rango (70–180) · {{ formatoNumero(estadisticas.low, 0) }} % por debajo · {{ formatoNumero(estadisticas.high, 0) }} % por encima
          </p>
        }

        @if (medicionSeleccionada(); as seleccion) {
          <p class="notice chart-sel" role="status">
            <strong>{{ formatoHora(seleccion.t) }}</strong> · {{ seleccion.g }} mg/dL · {{ kindLabel(seleccion.kind) }} · {{ seleccion.label }}
            @if (seleccion.note) { · «{{ seleccion.note }}» }
          </p>
        } @else {
          <p class="muted small">Toca un punto para ver su detalle.</p>
        }

        <details class="chart-table">
          <summary>Ver los valores en una tabla</summary>
          <table class="lines">
            <caption class="sr-only">Mediciones del día</caption>
            <thead><tr><th scope="col">Hora</th><th scope="col">mg/dL</th><th scope="col">Origen</th></tr></thead>
            <tbody>
              @for (medicion of grafica.measured; track $index) {
                <tr><td>{{ formatoHora(medicion.t) }}</td><td>{{ medicion.g }}</td><td>{{ medicion.label }}</td></tr>
              }
            </tbody>
          </table>
        </details>
      }
    }
  `,
})
export class GlucoseChart {
  readonly analysis = input.required<DayAnalysis>();
  /** Serie continua del sensor del día (`DayRecord.sensor`). */
  readonly sensor = input<number[] | undefined>(undefined);
  /** Errores pasados de la previsión (ver `buildBands`); con ellos se dibuja la banda alrededor de cada curva prevista. */
  readonly bands = input<BandModel | null>(null);
  protected readonly formatoNumero = formatearNumero;
  protected readonly stats = computed(() => {
    const estadisticas = seriesStats(this.sensor());
    return estadisticas.n ? estadisticas : null;
  });
  protected readonly ancho = ANCHO_GRAFICO;
  protected readonly alto = ALTO_GRAFICO;
  protected readonly margenes = MARGENES_GRAFICO;
  protected readonly formatoHora = formatearHora;
  protected readonly kindLabel = (tipo: MeasuredPoint['kind']) => KIND_LABEL[tipo];
  private readonly selIdx = signal<number | null>(null);

  /**
   * Elementos ocultos a voluntad (solo a la vista, no cambia ningún dato ni cálculo). El sensor continuo y las dosis no se pueden ocultar.
   * Se recuerdan solo mientras la pantalla está abierta, para no confundir una curva «que falta» con un fallo.
   */
  protected readonly hidden = signal<ReadonlySet<ChartLayer>>(new Set());
  protected show(capa: ChartLayer): boolean {
    return !this.hidden().has(capa);
  }
  protected showKind(tipo: MeasuredPoint['kind']): boolean {
    return this.show(tipo === 'capilar' ? 'capilar' : tipo === 'ejercicio' ? 'ejercicio' : 'monitor');
  }
  protected toggle(capa: ChartLayer): void {
    this.hidden.update((ocultas) => {
      const nuevasOcultas = new Set(ocultas);
      if (!nuevasOcultas.delete(capa)) nuevasOcultas.add(capa);
      return nuevasOcultas;
    });
  }
  protected showAll(): void {
    this.hidden.set(new Set());
  }

  protected readonly medicionSeleccionada = computed(() => {
    const indice = this.selIdx();
    const analisis = this.analysis();
    const medicion = indice === null ? null : (analisis.measured[indice] ?? null);
    return medicion && this.showKind(medicion.kind) ? medicion : null;
  });

  /** Punto de la curva que se está recorriendo (índice en `scrub`). */
  private readonly scrubIdx = signal<number | null>(null);

  /** Posición, color y recuadro del punto recorrido (null si no hay ninguno). */
  protected scrubAt(grafico: ChartView): ScrubView | null {
    const indice = this.scrubIdx();
    const punto = indice === null ? null : grafico.scrub[indice];
    if (!punto) return null;
    const posicionX = grafico.x(punto.t);
    const posicionY = grafico.y(punto.g);
    const clase = classify(punto.g, null)?.cls ?? 'enRango';
    // el recuadro va a un lado del punto y se da la vuelta cerca de los bordes
    const cuadroX = posicionX + 14 + 150 > ANCHO_GRAFICO - MARGENES_GRAFICO.r ? posicionX - 14 - 150 : posicionX + 14;
    const cuadroY = Math.min(Math.max(posicionY - 23, MARGENES_GRAFICO.t + 2), ALTO_GRAFICO - MARGENES_GRAFICO.b - 48);
    return { x: posicionX, y: posicionY, bx: cuadroX, by: cuadroY, g: punto.g, time: formatearHora(punto.t), color: CLS_COLOR[clase] };
  }

  protected onPointer(evento: PointerEvent, grafico: ChartView): void {
    if (!grafico.scrub.length) return;
    const elementoSvg = evento.currentTarget as SVGSVGElement;
    const rectangulo = elementoSvg.getBoundingClientRect();
    if (!rectangulo.width) return;
    // si solo se pasa el ratón se sigue el puntero; con dedo o ratón pulsado, también
    if (evento.pointerType === 'mouse' && evento.type === 'pointerdown') elementoSvg.setPointerCapture?.(evento.pointerId);
    // eventos fuera del gráfico (p. ej. un movimiento de ratón que genera el navegador al hacer scroll) no cambian nada
    if (evento.clientX < rectangulo.left || evento.clientX > rectangulo.right || evento.clientY < rectangulo.top || evento.clientY > rectangulo.bottom) return;
    const posicionXSvg = ((evento.clientX - rectangulo.left) / rectangulo.width) * ANCHO_GRAFICO;
    const minuto = grafico.t0 + ((posicionXSvg - MARGENES_GRAFICO.l) / (ANCHO_GRAFICO - MARGENES_GRAFICO.l - MARGENES_GRAFICO.r)) * (grafico.t1 - grafico.t0);
    const indice = nearest(grafico.scrub, minuto);
    // si en ese punto no hay lectura (sensor apagado o sin datos) no se enseña nada
    this.scrubIdx.set(indice >= 0 && Math.abs(grafico.scrub[indice].t - minuto) <= 20 ? indice : null);
  }

  protected onLeave(evento: PointerEvent): void {
    // con el dedo el punto se queda donde se soltó; con el ratón desaparece al salir
    if (evento.pointerType === 'mouse') this.scrubIdx.set(null);
  }

  protected onKey(evento: KeyboardEvent, grafico: ChartView): void {
    const cantidad = grafico.scrub.length;
    if (!cantidad) return;
    const indiceActual = this.scrubIdx();
    let next: number | null = indiceActual;
    if (evento.key === 'ArrowRight') next = indiceActual === null ? 0 : Math.min(cantidad - 1, indiceActual + (evento.shiftKey ? 12 : 1));
    else if (evento.key === 'ArrowLeft') next = indiceActual === null ? cantidad - 1 : Math.max(0, indiceActual - (evento.shiftKey ? 12 : 1));
    else if (evento.key === 'Home') next = 0;
    else if (evento.key === 'End') next = cantidad - 1;
    else if (evento.key === 'Escape') next = null;
    else return;
    evento.preventDefault();
    this.scrubIdx.set(next);
  }

  /** Texto bajo la gráfica sobre la banda: solo si hay alguna curva prevista y se ha podido evaluar el historial. */
  protected bandNote(grafico: { curves: Array<{ band: string | null }> }): { text: string; warn: boolean } | null {
    const modelo = this.bands();
    if (!modelo || !grafico.curves.length) return null;
    if (!modelo.ready) {
      return { text: `Aún sin banda de incertidumbre: hay ${modelo.have} comparaciones previsto-real a las 2 h y hacen falta ${modelo.needed}. Se irán sumando al importar el CSV del sensor.`, warn: false };
    }
    if (!grafico.curves.some((curva) => curva.band)) return null;
    const margen = Math.round(modelo.width120 ?? 0);
    const porcentaje = Math.round((BAND_HI - BAND_LO) * 100);
    return modelo.wide
      ? { text: `Previsión poco fiable: a las 2 h el ${porcentaje} % de los casos parecidos cayó en un margen de ${margen} mg/dL. Tómala solo como una idea general.`, warn: true }
      : { text: `A las 2 h el ${porcentaje} % de los casos parecidos cayó en un margen de ${margen} mg/dL alrededor de la curva (con ${modelo.have} comparaciones). Es solo informativo.`, warn: false };
  }

  protected pick(indice: number): void {
    this.selIdx.update((indiceActual) => (indiceActual === indice ? null : indice));
  }

  protected readonly vista = computed(() => {
    const analisis = this.analysis();
    const measured = analisis.measured;
    const preds = analisis.episodes.filter((episodio) => episodio.points.length > 1);
    const puntosSensor = seriesPoints(this.sensor());
    const hasData = measured.length > 0 || puntosSensor.length > 0;

    // Rango horario: ajustado a los datos, mínimo 6 h, en horas redondas
    const minutos = [...puntosSensor.map((punto) => punto.t), ...measured.map((medicion) => medicion.t), ...analisis.doses.map((dosis) => dosis.t), ...preds.flatMap((episodio) => [episodio.points[0].t, episodio.points[episodio.points.length - 1].t])];
    let minutoInicio = minutos.length ? Math.min(...minutos) : 360;
    let minutoFin = minutos.length ? Math.max(...minutos) : 1320;
    minutoInicio = Math.max(0, Math.floor((minutoInicio - 30) / 60) * 60);
    minutoFin = Math.min(1440, Math.ceil((minutoFin + 30) / 60) * 60);
    if (minutoFin - minutoInicio < 360) minutoFin = Math.min(1440, minutoInicio + 360);
    if (minutoFin - minutoInicio < 360) minutoInicio = Math.max(0, minutoFin - 360);

    const bandPts = preds.map((episodio) => bandFor(this.bands(), episodio));
    const vals = [
      ...puntosSensor.map((punto) => punto.g),
      ...measured.map((medicion) => medicion.g),
      ...preds.flatMap((episodio) => episodio.points.map((punto) => punto.g)),
      ...bandPts.flatMap((banda) => (banda ?? []).map((punto) => punto.hi)),
    ];
    const yMin = 40;
    const yMax = Math.max(250, Math.ceil((Math.max(0, ...vals) + 15) / 50) * 50);

    const escalaX = (minuto: number) => MARGENES_GRAFICO.l + ((minuto - minutoInicio) / (minutoFin - minutoInicio)) * (ANCHO_GRAFICO - MARGENES_GRAFICO.l - MARGENES_GRAFICO.r);
    const escalaY = (glucosa: number) => MARGENES_GRAFICO.t + (1 - (Math.min(Math.max(glucosa, yMin), yMax) - yMin) / (yMax - yMin)) * (ALTO_GRAFICO - MARGENES_GRAFICO.t - MARGENES_GRAFICO.b);

    const stepH = minutoFin - minutoInicio > 840 ? 120 : 60;
    const xTicks: Tick[] = [];
    for (let minutoMarca = Math.ceil(minutoInicio / stepH) * stepH; minutoMarca <= minutoFin; minutoMarca += stepH) xTicks.push({ pos: minutoMarca, label: formatearHora(minutoMarca) });
    const yTicks: Tick[] = [];
    for (let glucosaMarca = 50; glucosaMarca <= yMax; glucosaMarca += 50) yTicks.push({ pos: glucosaMarca, label: String(glucosaMarca) });

    const dots: Dot[] = measured.map((medicion, index) => {
      const clasificacion = classify(medicion.g, medicion.arrow);
      return {
        x: escalaX(medicion.t),
        y: escalaY(medicion.g),
        color: CLS_COLOR[clasificacion?.cls ?? 'enRango'],
        shape: medicion.kind === 'capilar' ? 'diamond' : medicion.kind === 'ejercicio' ? 'triangle' : 'circle',
        p: medicion,
        index,
      };
    });
    const line = measured.map((medicion, indice) => `${indice ? 'L' : 'M'}${escalaX(medicion.t).toFixed(1)} ${escalaY(medicion.g).toFixed(1)}`).join(' ');

    // una línea por tramo: si faltan lecturas más de 20 min (sensor apagado, calentamiento…) no se unen
    const sensorPaths: string[] = [];
    let trazoActual = '';
    let minutoAnterior = -999;
    for (const puntoSensor of puntosSensor) {
      const coordenada = `${escalaX(puntoSensor.t).toFixed(1)} ${escalaY(puntoSensor.g).toFixed(1)}`;
      trazoActual = puntoSensor.t - minutoAnterior > 20 || !trazoActual ? (trazoActual && sensorPaths.push(trazoActual), `M${coordenada}`) : `${trazoActual}L${coordenada}`;
      minutoAnterior = puntoSensor.t;
    }
    if (trazoActual) sensorPaths.push(trazoActual);

    const curves = preds.map((episodio, indice) => {
      const banda = bandPts[indice];
      // polígono: borde alto de izquierda a derecha y borde bajo de derecha a izquierda
      const band = banda
        ? banda.map((punto, indice) => `${indice ? 'L' : 'M'}${escalaX(punto.t).toFixed(1)} ${escalaY(punto.hi).toFixed(1)}`).join(' ') +
          [...banda].reverse().map((punto) => `L${escalaX(punto.t).toFixed(1)} ${escalaY(punto.lo).toFixed(1)}`).join('') +
          'Z'
        : null;
      return { name: episodio.mealId, band, d: episodio.points.map((punto, indice) => `${indice ? 'L' : 'M'}${escalaX(punto.t).toFixed(1)} ${escalaY(punto.g).toFixed(1)}`).join(' ') };
    });
    const hasBand = curves.some((curva) => curva.band);

    // dosis: si dos etiquetas quedan muy juntas, la segunda baja una fila
    const doses: Array<{ x: number; text: string; row: number }> = [];
    let lastX = -999;
    let fila = 0;
    for (const dosis of [...analisis.doses].sort((primera, segunda) => primera.t - segunda.t)) {
      const posicionXDosis = escalaX(dosis.t);
      fila = posicionXDosis - lastX < 58 ? (fila + 1) % 3 : 0;
      lastX = posicionXDosis;
      const lenta = dosis.label.includes('lenta');
      doses.push({ x: posicionXDosis, row: fila, text: `${lenta ? 'L' : 'R'} ${dosis.units.toLocaleString('es-ES')} U` });
    }

    // lo que se puede recorrer: la serie continua del sensor y, si no la hay, las mediciones anotadas
    const scrub: Array<{ t: number; g: number }> = puntosSensor.length ? puntosSensor : [...measured].sort((primero, segundo) => primero.t - segundo.t).map((medicion) => ({ t: medicion.t, g: medicion.g }));

    return { hasData, x: escalaX, y: escalaY, xTicks, yTicks, yMin, yMax, dots, line, curves, hasBand, doses, measured, sensorPaths, scrub, t0: minutoInicio, t1: minutoFin };
  });
}
