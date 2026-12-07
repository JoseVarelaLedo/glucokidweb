import { Component, computed, inject, input, signal } from '@angular/core';
import { Router } from '@angular/router';
import { CalibrationService } from '../core/calibration.service';
import { DataService } from '../core/data.service';
import { DayRecord, Food } from '../core/models';
import { findFood } from '../core/predict';
import { fechaDeHoy, rellenarConCero } from '../core/util';

interface Cell {
  date: string;
  day: number;
  veces: number;
}

/**
 * Calendario de un alimento: marca los días en los que se anotó en alguna comida y, al pulsar uno, abre ese día en el registro.
 *
 * Lecturas de Firestore: solo se pide el mes que se está viendo (una vez por mes y por apertura del editor), y como mucho unos 30
 * documentos. Si el historial de la sesión ya está cargado se usa para pintar al instante el mes, mientras llega el mes completo.
 * Los alimentos de las comidas se guardan por nombre, así que se reconocen igual que en el resto de la app (`findFood`).
 */
@Component({
  selector: 'app-food-calendar',
  template: `
    <section class="calendar food-cal" aria-label="Días en los que se ha ingerido este alimento">
      <h4 class="fc-title">Días en los que se ha ingerido este alimento</h4>
      <div class="cal-head">
        <button type="button" class="icon-btn" (click)="shift(-1)" aria-label="Mes anterior">‹</button>
        <strong class="cal-title">{{ title() }}</strong>
        <button type="button" class="icon-btn" (click)="shift(1)" aria-label="Mes siguiente">›</button>
      </div>
      <div class="cal-grid" role="grid">
        @for (diaSemana of weekdays; track diaSemana) {
          <span class="cal-wd" aria-hidden="true">{{ diaSemana }}</span>
        }
        @for (celda of cells(); track $index) {
          @if (celda) {
            <button
              type="button"
              class="cal-day"
              [class.eaten]="celda.veces > 0"
              [class.today]="celda.date === today"
              [disabled]="celda.veces === 0"
              [attr.aria-label]="label(celda)"
              (click)="open(celda.date)"
            >
              <span>{{ celda.day }}</span>
            </button>
          } @else {
            <span></span>
          }
        }
      </div>
      <p class="muted small fc-count" role="status">
        @if (error()) {
          {{ error() }}
        } @else if (loading()) {
          Cargando el mes…
        } @else if (total().veces === 0) {
          No consta en este mes.
        } @else {
          {{ total().veces }} {{ total().veces === 1 ? 'vez' : 'veces' }} este mes, en {{ total().dias }} {{ total().dias === 1 ? 'día' : 'días' }}.
        }
      </p>
      <div class="cal-legend"><span><i class="fc-swatch"></i> día en el que se ha tomado (púlsalo para abrirlo)</span></div>
    </section>
  `,
  styles: `
    .fc-title {
      margin: 0 0 8px;
      font-size: 0.95rem;
    }
    .cal-day:disabled {
      cursor: default;
      opacity: 0.55;
    }
    .cal-day.eaten {
      background: #c62828;
      color: #fff;
      opacity: 1;
      cursor: pointer;
    }
    .cal-day.eaten.today {
      border-color: var(--text, currentColor);
    }
    .fc-count {
      margin: 8px 0 0;
    }
    .fc-swatch {
      display: inline-block;
      width: 10px;
      height: 10px;
      border-radius: 3px;
      background: #c62828;
      vertical-align: middle;
      margin-right: 4px;
    }
  `,
})
export class FoodCalendar {
  readonly food = input.required<Food>();

  private readonly data = inject(DataService);
  private readonly calib = inject(CalibrationService);
  private readonly router = inject(Router);

  protected readonly weekdays = ['L', 'M', 'X', 'J', 'V', 'S', 'D'];
  protected readonly today = fechaDeHoy();
  private readonly view = signal(fechaDeHoy().slice(0, 7));
  protected readonly loading = signal(false);
  protected readonly error = signal('');

  /** Por mes (YYYY-MM): nombres de los alimentos anotados cada día. No depende del alimento elegido, así que se reutiliza al cambiar de alimento. */
  private readonly monthItems = signal<Record<string, Record<string, string[]>>>({});
  private readonly requested = new Set<string>();

  constructor() {
    // se carga el mes visible cada vez que cambia
    queueMicrotask(() => this.ensureMonth(this.view()));
  }

  protected readonly title = computed(() => {
    const [anio, mes] = this.view().split('-').map(Number);
    const titulo = new Date(anio, mes - 1, 1).toLocaleDateString('es-ES', { month: 'long', year: 'numeric' });
    return titulo.charAt(0).toUpperCase() + titulo.slice(1);
  });

  /** Veces que consta el alimento cada día del mes visible. */
  private readonly timesByDay = computed<Record<string, number>>(() => {
    const meses = this.monthItems()[this.view()] ?? {};
    const catalogo = this.data.foods();
    const idAlimento = this.food().id;
    const out: Record<string, number> = {};
    for (const [fecha, nombres] of Object.entries(meses)) {
      let veces = 0;
      for (const nombre of nombres) if (findFood(nombre, catalogo)?.id === idAlimento) veces++;
      if (veces) out[fecha] = veces;
    }
    return out;
  });

  protected readonly cells = computed<Array<Cell | null>>(() => {
    const [anio, mes] = this.view().split('-').map(Number);
    const lead = (new Date(anio, mes - 1, 1).getDay() + 6) % 7; // semana que empieza en lunes
    const days = new Date(anio, mes, 0).getDate();
    const veces = this.timesByDay();
    const out: Array<Cell | null> = Array.from({ length: lead }, () => null);
    for (let numeroDia = 1; numeroDia <= days; numeroDia++) {
      const fecha = `${anio}-${rellenarConCero(mes)}-${rellenarConCero(numeroDia)}`;
      out.push({ date: fecha, day: numeroDia, veces: veces[fecha] ?? 0 });
    }
    return out;
  });

  protected readonly total = computed(() => {
    const veces = Object.values(this.timesByDay());
    return { veces: veces.reduce((suma, cantidad) => suma + cantidad, 0), dias: veces.length };
  });

  protected shift(meses: number): void {
    const [anio, mes] = this.view().split('-').map(Number);
    const fecha = new Date(anio, mes - 1 + meses, 1);
    const mesNuevo = `${fecha.getFullYear()}-${rellenarConCero(fecha.getMonth() + 1)}`;
    this.view.set(mesNuevo);
    this.ensureMonth(mesNuevo);
  }

  protected label(celda: Cell): string {
    return celda.veces ? `${celda.day}, ${celda.veces === 1 ? 'una vez' : celda.veces + ' veces'} este alimento. Pulsa para abrir el día` : `${celda.day}`;
  }

  protected open(fecha: string): void {
    void this.router.navigate(['/registro'], { queryParams: { fecha } });
  }

  private nombres(dias: DayRecord[]): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const dia of dias) {
      const lista: string[] = [];
      for (const comida of dia.meals ?? []) for (const entrada of comida.items ?? []) if (entrada.name) lista.push(entrada.name);
      if (lista.length) out[dia.date] = lista;
    }
    return out;
  }

  private store(mes: string, dias: DayRecord[]): void {
    this.monthItems.update((actual) => ({ ...actual, [mes]: this.nombres(dias) }));
  }

  private ensureMonth(mes: string): void {
    if (this.requested.has(mes)) return;
    this.requested.add(mes);
    // 1) pintado inmediato con el historial de la sesión, si ya estaba cargado y cubre ese mes
    const delMes = this.calib.history().filter((dia) => dia.date.startsWith(mes));
    if (delMes.length) this.store(mes, delMes);
    // 2) el mes completo desde los datos guardados (como mucho unos 30 documentos)
    this.loading.set(true);
    this.error.set('');
    this.data
      .getMonth(mes)
      .then((dias) => this.store(mes, dias))
      .catch((error) => {
        this.requested.delete(mes);
        this.error.set('No se han podido cargar los días de este mes. ' + (error instanceof Error ? error.message : ''));
      })
      .finally(() => this.loading.set(false));
  }
}
