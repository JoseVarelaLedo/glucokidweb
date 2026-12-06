import { Component, computed, input, linkedSignal, output } from '@angular/core';
import { DayMark } from '../core/models';
import { rellenarConCero, fechaDeHoy } from '../core/util';

interface Cell {
  date: string;
  day: number;
}

@Component({
  selector: 'app-calendar',
  template: `
    <section class="card calendar" aria-label="Calendario">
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
              [class.sel]="celda.date === selected()"
              [class.today]="celda.date === today"
              [attr.aria-label]="label(celda)"
              [attr.aria-current]="celda.date === selected() ? 'date' : null"
              (click)="pick.emit(celda.date)"
            >
              <span>{{ celda.day }}</span>
              @if (marks()[celda.date]; as marca) {
                @if (marca.worst === 'hipo') {
                  <i class="dot hipo"></i>
                } @else if (marca.worst === 'hiper') {
                  <i class="dot hiper"></i>
                } @else if (marca.hasData) {
                  <i class="dot has"></i>
                }
              }
            </button>
          } @else {
            <span></span>
          }
        }
      </div>
      <div class="cal-legend">
        <span><i class="dot has"></i> con registro</span>
        <span><i class="dot hipo"></i> hipoglucemia</span>
        <span><i class="dot hiper"></i> hiperglucemia</span>
      </div>
    </section>
  `,
})
export class Calendar {
  readonly selected = input.required<string>();
  readonly marks = input<Record<string, DayMark>>({});
  readonly pick = output<string>();
  readonly monthChange = output<string>();

  protected readonly weekdays = ['L', 'M', 'X', 'J', 'V', 'S', 'D'];
  protected readonly today = fechaDeHoy();
  private readonly view = linkedSignal(() => this.selected().slice(0, 7));

  protected readonly title = computed(() => {
    const [anio, mes] = this.view().split('-').map(Number);
    const titulo = new Date(anio, mes - 1, 1).toLocaleDateString('es-ES', { month: 'long', year: 'numeric' });
    return titulo.charAt(0).toUpperCase() + titulo.slice(1);
  });

  protected readonly cells = computed<Array<Cell | null>>(() => {
    const [anio, mes] = this.view().split('-').map(Number);
    const lead = (new Date(anio, mes - 1, 1).getDay() + 6) % 7; // semana que empieza en lunes
    const days = new Date(anio, mes, 0).getDate();
    const out: Array<Cell | null> = Array.from({ length: lead }, () => null);
    for (let numeroDia = 1; numeroDia <= days; numeroDia++) out.push({ date: `${anio}-${rellenarConCero(mes)}-${rellenarConCero(numeroDia)}`, day: numeroDia });
    return out;
  });

  protected shift(meses: number): void {
    const [anio, mes] = this.view().split('-').map(Number);
    const fecha = new Date(anio, mes - 1 + meses, 1);
    const mesNuevo = `${fecha.getFullYear()}-${rellenarConCero(fecha.getMonth() + 1)}`;
    this.view.set(mesNuevo);
    this.monthChange.emit(mesNuevo);
  }

  protected label(celda: Cell): string {
    const marca = this.marks()[celda.date];
    const extra = marca?.worst === 'hipo' ? ', con hipoglucemia' : marca?.worst === 'hiper' ? ', con hiperglucemia' : marca?.hasData ? ', con registro' : '';
    return `${celda.day}${extra}`;
  }
}
