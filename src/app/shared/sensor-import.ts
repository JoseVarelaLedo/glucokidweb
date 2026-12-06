import { Component, computed, inject, output, signal } from '@angular/core';
import { CalibrationService } from '../core/calibration.service';
import { DataService } from '../core/data.service';
import { LibreCsvError, LibreParse, MAX_CSV_BYTES, decodeCsv, parseLibreCsv } from '../core/libre-csv';
import { mergeSeries, seriesByDay } from '../core/libre-import';
import { formatearNumero, fechaDeHoy } from '../core/util';

interface Preview {
  parse: LibreParse;
  series: Map<string, number[]>;
  days: number;
  readings: number;
  added: number;
  changed: number;
  /** Fechas con un evento del sensor que todavía no están anotadas como cambio de sensor. */
  events: string[];
}

const formatoDiaMesAnio = (fecha: string): string => `${fecha.slice(8, 10)}/${fecha.slice(5, 7)}/${fecha.slice(0, 4)}`;

/**
 * Importa el CSV que se descarga de la web del monitor (FreeStyle Libre / LibreView) y lo guarda como serie continua de cada día,
 * para verla en la gráfica y en las instantáneas. No rellena las mediciones manuales ni cambia dosis.
 * El nombre del archivo y la primera línea (que lleva el nombre del niño) no se muestran ni se guardan.
 */
@Component({
  selector: 'app-sensor-import',
  template: `
    <section class="card sensor-import">
      <h3>Importar datos del sensor</h3>
      <p class="muted small">
        Descarga el CSV de glucosa desde la web del monitor y súbelo aquí (por ejemplo una vez por semana). Las lecturas continuas se
        guardan en cada día y aparecen en su gráfica y en sus instantáneas, y sirven además para emparejar cada capilar con el sensor (pestaña Monitor). Las mediciones que anotas a mano no se tocan.
      </p>
      <div class="row gap">
        <label class="btn small primary file-btn" for="sensor-file">{{ busy() ? 'Leyendo…' : 'Elegir archivo CSV…' }}</label>
        <input id="sensor-file" class="sr-only" type="file" accept=".csv,text/csv,text/plain" [disabled]="busy()" (change)="onFile($event)" />
      </div>

      @if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }
      @if (done()) {
        <p class="notice" role="status">{{ done() }}</p>
      }

      @if (preview(); as vistaPrevia) {
        <div class="sensor-preview">
          <p>
            <strong>{{ formatoNumero(vistaPrevia.parse.history.length, 0) }}</strong> lecturas continuas del
            <strong>{{ formatoFecha(vistaPrevia.parse.first) }}</strong> al <strong>{{ formatoFecha(vistaPrevia.parse.last) }}</strong> ({{ vistaPrevia.days }} {{ vistaPrevia.days === 1 ? 'día' : 'días' }}).
          </p>
          <ul class="sensor-facts">
            <li><strong>{{ formatoNumero(vistaPrevia.added, 0) }}</strong> lecturas nuevas se guardarán.</li>
            @if (vistaPrevia.readings - vistaPrevia.added - vistaPrevia.changed > 0) {
              <li>{{ formatoNumero(vistaPrevia.readings - vistaPrevia.added - vistaPrevia.changed, 0) }} ya estaban guardadas.</li>
            }
            @if (vistaPrevia.changed) {
              <li>{{ formatoNumero(vistaPrevia.changed, 0) }} se sustituirán porque la misma hora tenía otro valor.</li>
            }
          </ul>
          <p class="muted small">
            No se importan: {{ vistaPrevia.parse.scans.length }} {{ vistaPrevia.parse.scans.length === 1 ? 'escaneo' : 'escaneos' }},
            {{ vistaPrevia.parse.strips.length }} {{ vistaPrevia.parse.strips.length === 1 ? 'glucemia de tira' : 'glucemias de tira' }}, insulina, comidas ni notas.
            @if (vistaPrevia.parse.ignored) { {{ vistaPrevia.parse.ignored }} {{ vistaPrevia.parse.ignored === 1 ? 'línea' : 'líneas' }} con fecha o valor ilegibles se han saltado. }
            @if (vistaPrevia.parse.unit === 'mmol/L') { Valores convertidos de mmol/L a mg/dL. }
          </p>

          @if (vistaPrevia.events.length) {
            <fieldset class="sensor-events">
              <legend>Eventos del sensor en el archivo</legend>
              <p class="muted small">
                Pueden ser arranques o cambios de sensor, pero el archivo no lo dice con certeza. Marca solo los que sepas que fueron un
                cambio de sensor para anotarlos en la pestaña Monitor.
              </p>
              @for (evento of vistaPrevia.events; track evento) {
                <label class="check"><input type="checkbox" [checked]="picked().has(evento)" (change)="toggle(evento)" /> {{ formatoFecha(evento) }}</label>
              }
            </fieldset>
          }

          <div class="row gap">
            <button type="button" class="btn primary" [disabled]="busy() || (!vistaPrevia.added && !vistaPrevia.changed && !picked().size)" (click)="apply()">
              {{ busy() ? 'Importando…' : 'Importar' }}
            </button>
            <button type="button" class="btn ghost" [disabled]="busy()" (click)="clear()">Cancelar</button>
          </div>
        </div>
      }
    </section>
  `,
})
export class SensorImport {
  private readonly data = inject(DataService);
  private readonly calib = inject(CalibrationService);
  readonly imported = output<void>();

  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly done = signal('');
  protected readonly preview = signal<Preview | null>(null);
  protected readonly picked = signal<ReadonlySet<string>>(new Set());
  protected readonly formatoNumero = formatearNumero;
  protected readonly formatoFecha = formatoDiaMesAnio;
  protected readonly hasPreview = computed(() => this.preview() !== null);

  protected clear(): void {
    this.preview.set(null);
    this.picked.set(new Set());
  }

  protected toggle(fecha: string): void {
    this.picked.update((seleccion) => {
      const nuevaSeleccion = new Set(seleccion);
      if (nuevaSeleccion.has(fecha)) nuevaSeleccion.delete(fecha);
      else nuevaSeleccion.add(fecha);
      return nuevaSeleccion;
    });
  }

  protected async onFile(evento: Event): Promise<void> {
    const input = evento.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = ''; // permite elegir de nuevo el mismo archivo
    this.error.set('');
    this.done.set('');
    this.clear();
    if (!file) return;
    if (file.size > MAX_CSV_BYTES) {
      this.error.set('El archivo es demasiado grande para ser la exportación del monitor.');
      return;
    }
    this.busy.set(true);
    try {
      const parse = parseLibreCsv(decodeCsv(await file.arrayBuffer()));
      const series = seriesByDay(parse, fechaDeHoy());
      if (!series.size) {
        this.error.set('El archivo no trae lecturas continuas (historial) que importar.');
        return;
      }
      // Qué hay ya guardado, para decir cuántas lecturas son nuevas.
      const stored = await this.data.getRange(parse.first, parse.last);
      const byDate = new Map(stored.map((dia) => [dia.date, dia.sensor]));
      let readings = 0;
      let added = 0;
      let changed = 0;
      for (const [date, lecturasEntrantes] of series) {
        const fusion = mergeSeries(byDate.get(date), lecturasEntrantes);
        readings += lecturasEntrantes.length / 2;
        added += fusion.added;
        changed += fusion.changed;
      }
      const known = new Set(this.data.settings().sensors ?? []);
      const today = fechaDeHoy();
      this.preview.set({
        parse,
        series,
        days: series.size,
        readings,
        added,
        changed,
        events: parse.eventDates.filter((fecha) => fecha <= today && !known.has(fecha)),
      });
    } catch (error) {
      this.error.set(error instanceof LibreCsvError ? error.message : 'No se ha podido leer el archivo. ' + (error instanceof Error ? error.message : ''));
    } finally {
      this.busy.set(false);
    }
  }

  protected async apply(): Promise<void> {
    const vistaPrevia = this.preview();
    if (!vistaPrevia || this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    try {
      const resultado = await this.data.importSensor(vistaPrevia.series);
      const sensors = [...this.picked()];
      if (sensors.length) {
        const list = [...new Set([...(this.data.settings().sensors ?? []), ...sensors])].sort();
        this.data.settings.update((ajustes) => ({ ...ajustes, sensors: list }));
        await this.data.saveSettings(this.data.settings());
      }
      // el informe y las bandas usan este historial: se refresca para que incluya lo recién importado
      if (resultado.added || resultado.changed || sensors.length) void this.calib.reload();
      this.done.set(
        resultado.added || resultado.changed
          ? `Importadas ${formatearNumero(resultado.added + resultado.changed, 0)} lecturas en ${resultado.days} ${resultado.days === 1 ? 'día' : 'días'}.` +
              (sensors.length ? ` ${sensors.length} ${sensors.length === 1 ? 'cambio' : 'cambios'} de sensor anotado${sensors.length === 1 ? '' : 's'}.` : '')
          : sensors.length
            ? `Anotados ${sensors.length} cambio${sensors.length === 1 ? '' : 's'} de sensor. No había lecturas nuevas.`
            : 'No había nada nuevo que importar.',
      );
      this.clear();
      this.imported.emit();
    } catch (error) {
      this.error.set('No se ha podido guardar la importación. Puedes volver a intentarlo: lo ya guardado no se duplica. ' + (error instanceof Error ? error.message : ''));
    } finally {
      this.busy.set(false);
    }
  }
}
