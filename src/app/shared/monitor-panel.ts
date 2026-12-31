import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  Calibration,
  GroupRow,
  MIN_BACKTEST,
  MIN_GROUP,
  MIN_PAIRS,
  MIN_RELIABLE,
  PAIR_MAX_GAP_MIN,
  WINDOW_DAYS,
  sensorDayOf,
} from '../core/calibration';
import { CalibrationService } from '../core/calibration.service';
import { DataService } from '../core/data.service';
import { formatearHora } from '../core/predict';
import { isValidTime, sensorExpiresAt } from '../core/sensor-expiry';
import { fechaDeHoy, formatearNumero, nowTime } from '../core/util';

const ANCHO_GRAFICO = 320;
const MARGENES_GRAFICO = { l: 40, r: 12, t: 12, b: 34 };

const formatoConSigno = (valor: number | null, decimales = 0): string => (valor === null ? '—' : (valor > 0 ? '+' : valor < 0 ? '−' : '') + formatearNumero(Math.abs(valor), decimales));

/** Cambio de sensor anotado; `time` va vacío si se anotó solo el día. */
interface SensorChange {
  date: string;
  time: string;
}

/** Fiabilidad del sensor frente a las glucemias capilares, y registro de los cambios de sensor. */
@Component({
  selector: 'app-monitor-panel',
  imports: [FormsModule],
  template: `
    @if (calib.error()) {
      <section class="card center pad">
        <p class="error">{{ calib.error() }}</p>
        <button type="button" class="btn primary" (click)="calib.reload()">Reintentar</button>
      </section>
    } @else if (!calibracionActual()) {
      <p class="center muted pad">Analizando los últimos {{ window }} días…</p>
    } @else if (calibracionActual(); as calibracion) {
      <section class="card mon-status" [class.ok]="calibracion.status === 'fiable'" [class.warn]="calibracion.status === 'sin-mejora'">
        <h3>Fiabilidad del sensor</h3>
        <p class="evo-headline">{{ headline(calibracion) }}</p>
        <div class="mon-progress" role="progressbar" [attr.aria-valuenow]="calibracion.n" aria-valuemin="0" [attr.aria-valuemax]="reliable" aria-label="Pares sensor–capilar reunidos">
          <span [style.width.%]="progress(calibracion)"></span>
        </div>
        <p class="muted small">
          {{ calibracion.n }} {{ calibracion.n === 1 ? 'par reunido' : 'pares reunidos' }}
          @if (fromCsv(calibracion) > 0) { ({{ fromCsv(calibracion) }} {{ fromCsv(calibracion) === 1 ? 'sale' : 'salen' }} de la serie importada del CSV) }
          (hacen falta {{ reliable }} para dar avisos fiables) · últimos {{ window }} días.
        </p>
        <p class="muted small">
          Un <strong>par</strong> es un capilar con una lectura del sensor a menos de {{ gap }} minutos: la que anotaste a mano o, si no hay, la de la
          <strong>serie continua importada del CSV</strong> (se interpola entre las lecturas de antes y después del capilar, y la flecha se calcula con la pendiente de los
          15 minutos anteriores). Cuantos más pares, más fiable es lo aprendido: es preferible tardar meses a avisar con pocos datos. Los avisos solo aparecen en las
          lecturas cuando el aprendizaje se ha comprobado con datos que todavía no conocía.
        </p>
      </section>

      <!-- Sensor -->
      <section class="card">
        <h3>Cambios de sensor</h3>
        <p>
          @if (currentDay(); as dia) {
            Hoy es el <strong>día {{ dia }}</strong> del sensor actual.
            @if (currentExpiry(); as caducidad) {
              Caduca el <strong>{{ caducidad }}</strong>.
            } @else {
              Falta la hora de su cambio: edítalo para recibir los avisos a su hora.
            }
          } @else {
            No hay un cambio de sensor reciente anotado. Anótalo para estudiar si el sensor se desvía más al principio o al final.
          }
        </p>
        <div class="mon-sensor-form">
          <div class="field">
            <label for="mon-sensor-date">Fecha del cambio de sensor</label>
            <input id="mon-sensor-date" type="date" [max]="today" [ngModel]="newSensorDate()" (ngModelChange)="newSensorDate.set($event)" />
          </div>
          <div class="field">
            <label for="mon-sensor-time">Hora de sincronización</label>
            <input id="mon-sensor-time" type="time" [ngModel]="newSensorTime()" (ngModelChange)="newSensorTime.set($event)" />
          </div>
          <button type="button" class="btn small primary" (click)="addSensor()">Anotar cambio</button>
        </div>
        <p class="muted small">
          Anota el cambio al <strong>sincronizar</strong> el sensor nuevo, no al colocarlo: desde ese momento cuentan sus 15 días y dejan de salir los avisos del viejo.
        </p>
        @if (mensaje()) {
          <p class="notice" role="status">{{ mensaje() }}</p>
        }
        @if (sensorChanges().length) {
          <ul class="mon-sensors">
            @for (cambio of sensorChanges(); track cambio.date) {
              @if (editedChangeDate() === cambio.date) {
                <li class="editing">
                  <div class="mon-sensor-form">
                    <div class="field">
                      <label for="mon-edit-date">Fecha</label>
                      <input id="mon-edit-date" type="date" [max]="today" [ngModel]="editedDate()" (ngModelChange)="editedDate.set($event)" />
                    </div>
                    <div class="field">
                      <label for="mon-edit-time">Hora</label>
                      <input id="mon-edit-time" type="time" [ngModel]="editedTime()" (ngModelChange)="editedTime.set($event)" />
                    </div>
                    <button type="button" class="btn small primary" (click)="saveEditedSensor()">Guardar</button>
                    <button type="button" class="btn small ghost" (click)="cancelEditingSensor()">Cancelar</button>
                  </div>
                </li>
              } @else {
                <li>
                  <span>{{ cambio.date }} · @if (cambio.time) { {{ cambio.time }} } @else { <span class="muted">sin hora</span> }</span>
                  <span class="mon-sensor-actions">
                    <button type="button" class="btn small ghost" (click)="startEditingSensor(cambio)" [attr.aria-label]="'Editar el cambio de sensor del ' + cambio.date">
                      {{ cambio.time ? 'Editar' : 'Añadir hora' }}
                    </button>
                    <button type="button" class="icon-btn" (click)="removeSensor(cambio.date)" [attr.aria-label]="'Quitar el cambio de sensor del ' + cambio.date">×</button>
                  </span>
                </li>
              }
            }
          </ul>
        }
      </section>

      @if (calibracion.n === 0) {
        <section class="card center pad">
          <p class="muted">
            Todavía no hay pares. Registra una <strong>«Medición post…»</strong> de tipo <strong>capilar</strong> con la hora real y, o bien una lectura del sensor
            en los {{ gap }} minutos de diferencia, o bien importa el CSV del sensor de esos días (en <em>Importar datos del sensor</em>): así cada capilar se empareja sola.
          </p>
        </section>
      } @else {
        <section class="evo-kpis" aria-label="Resumen">
          <div class="card kpi">
            <span class="kpi-l">Diferencia media</span>
            <strong>{{ formatoSigno(calibracion.overall.bias) }} <small>mg/dL</small></strong>
            <span class="muted small">sensor − capilar @if (calibracion.overall.ci !== null) { · ±{{ formatoNumero(calibracion.overall.ci, 0) }} }</span>
          </div>
          <div class="card kpi">
            <span class="kpi-l">Error medio</span>
            <strong>{{ formatoNumero(calibracion.overall.mae, 0) }} <small>mg/dL</small></strong>
            <span class="muted small">sin corregir</span>
          </div>
          <div class="card kpi">
            <span class="kpi-l">Concordancia</span>
            <strong>{{ formatoNumero(calibracion.within15, 0) }} <small>%</small></strong>
            <span class="muted small">±15 mg/dL (&lt;100) o ±15 %</span>
          </div>
          <div class="card kpi">
            <span class="kpi-l">Hipos capilares</span>
            <strong>{{ calibracion.hypo.detected }} / {{ calibracion.hypo.n }}</strong>
            <span class="muted small">las marcó también el sensor · {{ calibracion.hypo.falseAlarms }} falsas alarmas</span>
          </div>
        </section>

        @if (calibracion.test.evaluated > 0 && calibracion.test.maeRaw !== null && calibracion.test.maeCorrected !== null) {
          <section class="card">
            <h3>¿Está funcionando el aprendizaje?</h3>
            <p>
              En {{ calibracion.test.evaluated }} comprobaciones sobre datos que aún no había visto, el sensor sin corregir se desvía
              <strong>{{ formatoNumero(calibracion.test.maeRaw, 1) }} mg/dL</strong> de media y con la corrección aprendida
              <strong>{{ formatoNumero(calibracion.test.maeCorrected, 1) }} mg/dL</strong>
              ({{ (calibracion.test.improvement ?? 0) >= 0 ? 'mejora' : 'empeora' }} un {{ formatoNumero(valorAbsoluto(calibracion.test.improvement ?? 0) * 100, 0) }} %).
            </p>
            @if (calibracion.test.evaluated < minBack) {
              <p class="muted small">Aún son pocas comprobaciones ({{ calibracion.test.evaluated }} de {{ minBack }}): no se saca ninguna conclusión.</p>
            }
          </section>
        }

        <!-- Gráfica sensor frente a capilar -->
        <section class="card evo-chart">
          <h3>Sensor frente a capilar</h3>
          <svg class="gchart scatter" [attr.viewBox]="'0 0 ' + ancho + ' ' + ancho" role="img" aria-label="Cada punto es un par: capilar en horizontal y sensor en vertical">
            @for (marca of ticks(); track marca) {
              <line [attr.x1]="margenes.l" [attr.x2]="ancho - margenes.r" [attr.y1]="posicionY(marca)" [attr.y2]="posicionY(marca)" class="grid" />
              <text [attr.x]="margenes.l - 5" [attr.y]="posicionY(marca) + 4" text-anchor="end" class="axis">{{ marca }}</text>
              <text [attr.x]="posicionX(marca)" [attr.y]="ancho - margenes.b + 15" text-anchor="middle" class="axis">{{ marca }}</text>
            }
            <line [attr.x1]="posicionX(minimoEje)" [attr.y1]="posicionY(minimoEje)" [attr.x2]="posicionX(maximoEje())" [attr.y2]="posicionY(maximoEje())" class="limit high" />
            @for (par of calibracion.pairs; track $index) {
              <circle [attr.cx]="posicionX(par.cap)" [attr.cy]="posicionY(par.mon)" r="4" class="evo-dot sc" />
            }
            <text [attr.x]="(ancho + margenes.l) / 2" [attr.y]="ancho - 4" text-anchor="middle" class="axis">Capilar (mg/dL)</text>
            <text x="10" [attr.y]="ancho / 2" text-anchor="middle" class="axis" [attr.transform]="'rotate(-90 10 ' + ancho / 2 + ')'">Sensor (mg/dL)</text>
          </svg>
          <p class="muted small">La línea discontinua es la coincidencia perfecta: por encima, el sensor marca de más; por debajo, de menos.</p>
        </section>

        <section class="card">
          <h3>Dónde se desvía</h3>
          <p class="muted small">Diferencia sensor − capilar (mediana ± intervalo del 95 %). Con menos de {{ minGroup }} pares no se saca conclusión.</p>
          <table class="lines evo-table">
            <caption class="sr-only">Diferencia por condiciones</caption>
            <thead><tr><th scope="col">Condición</th><th scope="col">Pares</th><th scope="col">Diferencia</th><th scope="col">Error medio</th></tr></thead>
            <tbody>
              @for (fila of rows(calibracion); track fila.label) {
                <tr [class.faint]="!fila.enough">
                  <th scope="row">{{ fila.label }}</th>
                  <td>{{ fila.n }}</td>
                  <td>
                    @if (fila.enough) { {{ formatoSigno(fila.bias) }} @if (fila.ci !== null) { <small class="muted">±{{ formatoNumero(fila.ci, 0) }}</small> } } @else { <small class="muted">pocos datos</small> }
                  </td>
                  <td>{{ fila.enough ? formatoNumero(fila.mae, 0) : '—' }}</td>
                </tr>
              }
            </tbody>
          </table>
        </section>

        @if (calibracion.model.n > 0) {
          <section class="card">
            <h3>Contraste con el modelo predictivo</h3>
            <p>
              En {{ calibracion.model.n }} pares el modelo (insulina, raciones y curva de acción) tenía una previsión para ese momento. Frente al capilar, el modelo se
              desvía <strong>{{ formatoNumero(calibracion.model.maeModelVsCap, 0) }} mg/dL</strong> de media y el sensor
              <strong>{{ formatoNumero(calibracion.model.maeMonVsCap, 0) }} mg/dL</strong>.
            </p>
            <p class="muted small">
              Se muestra solo para comparar. El modelo no se usa para corregir el sensor porque su error es
              {{ (calibracion.model.maeModelVsCap ?? 0) > (calibracion.model.maeMonVsCap ?? 0) ? 'mayor' : 'comparable' }} al del propio sensor.
            </p>
          </section>
        }

        <details class="chart-table card">
          <summary>Últimos pares</summary>
          <table class="lines evo-table">
            <caption class="sr-only">Últimos pares sensor–capilar</caption>
            <thead><tr><th scope="col">Día</th><th scope="col">Hora</th><th scope="col">Cap.</th><th scope="col">Mon.</th><th scope="col">Dif.</th><th scope="col">Sensor</th></tr></thead>
            <tbody>
              @for (par of recent(); track $index) {
                <tr>
                  <th scope="row">{{ par.date.slice(5) }}</th>
                  <td>{{ time(par.t) }}</td>
                  <td>{{ par.cap }}</td>
                  <td>{{ par.mon }} @if (par.src === 'sensor') { <small class="muted" title="Sale de la serie importada del CSV">csv</small> }</td>
                  <td>{{ formatoSigno(par.diff) }}</td>
                  <td>{{ par.sensorDay ?? '—' }}</td>
                </tr>
              }
            </tbody>
          </table>
        </details>
      }

      <p class="muted small">
        Informativo: se aprende de tus propias mediciones y puede equivocarse. No sustituye al capilar, que es el valor de referencia, ni a la
        valoración del equipo médico. Nunca se oculta ni se modifica un aviso de hipoglucemia del sensor.
      </p>
    }
  `,
})
export class MonitorPanel {
  protected readonly calib = inject(CalibrationService);
  private readonly data = inject(DataService);

  protected readonly ancho = ANCHO_GRAFICO;
  protected readonly margenes = MARGENES_GRAFICO;
  protected readonly window = WINDOW_DAYS;
  protected readonly reliable = MIN_RELIABLE;
  protected readonly minBack = MIN_BACKTEST;
  protected readonly minGroup = MIN_GROUP;
  protected readonly gap = PAIR_MAX_GAP_MIN;
  protected readonly minimoEje = 40;
  protected readonly today = fechaDeHoy();
  protected readonly formatoNumero = formatearNumero;
  protected readonly formatoSigno = formatoConSigno;
  protected readonly valorAbsoluto = Math.abs;
  protected readonly time = formatearHora;

  protected readonly calibracionActual = this.calib.calibracion;
  protected readonly newSensorDate = signal(fechaDeHoy());
  protected readonly newSensorTime = signal(nowTime());
  /** Fecha guardada del cambio que se está editando ('' si ninguno) y los valores del formulario de edición. */
  protected readonly editedChangeDate = signal('');
  protected readonly editedDate = signal('');
  protected readonly editedTime = signal('');
  protected readonly mensaje = signal('');

  protected readonly sensorChanges = computed<SensorChange[]>(() => this.allSensorChanges().reverse().slice(0, 12));
  protected readonly currentDay = computed(() => sensorDayOf(fechaDeHoy(), this.data.settings().sensors));

  /** Cuándo caduca el sensor actual («15/1 a las 10:30»), o '' si no se anotó la hora del cambio. */
  protected readonly currentExpiry = computed(() => {
    const ultimoCambio = this.sensorChanges().find((cambio) => cambio.date <= fechaDeHoy());
    if (!ultimoCambio?.time) return '';
    const caducidad = sensorExpiresAt(ultimoCambio.date, ultimoCambio.time);
    return `${caducidad.getDate()}/${caducidad.getMonth() + 1} a las ${caducidad.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })}`;
  });

  constructor() {
    void this.calib.reload(); // la pestaña siempre enseña datos al día
  }

  /** Pares cuya lectura del sensor sale de la serie importada del CSV. */
  protected fromCsv(calibracion: Calibration): number {
    return calibracion.pairs.filter((par) => par.src === 'sensor').length;
  }

  protected progress(calibracion: Calibration): number {
    return Math.min(100, (calibracion.n / MIN_RELIABLE) * 100);
  }

  protected headline(calibracion: Calibration): string {
    switch (calibracion.status) {
      case 'recopilando':
        return `Recopilando datos: aún no hay suficientes pares para estimar nada (${calibracion.n} de ${MIN_PAIRS}).`;
      case 'aprendiendo':
        return `Aprendiendo: ya hay una primera estimación, pero todavía no está comprobada. No se muestran avisos en las lecturas.`;
      case 'fiable':
        return `Validado: la corrección aprendida reduce el error del sensor un ${formatearNumero((calibracion.test.improvement ?? 0) * 100, 0)} % en comprobaciones con datos nuevos. Ya se muestran avisos en las lecturas.`;
      default:
        return `Sin diferencia predecible: con ${calibracion.n} pares, corregir el sensor no mejora su error (${formatearNumero(calibracion.test.maeRaw, 0)} mg/dL de media). No se muestran avisos.`;
    }
  }

  protected rows(calibracion: Calibration): GroupRow[] {
    return [...calibracion.byZone, ...calibracion.byArrow, ...calibracion.byBand].filter((fila) => fila.n > 0);
  }

  protected recent() {
    return [...(this.calibracionActual()?.pairs ?? [])].reverse().slice(0, 20);
  }

  /* ---- gráfica ---- */
  protected readonly maximoEje = computed(() => {
    const pairs = this.calibracionActual()?.pairs ?? [];
    const maximo = Math.max(250, ...pairs.flatMap((par) => [par.cap, par.mon]));
    return Math.ceil((maximo + 10) / 50) * 50;
  });
  protected readonly ticks = computed(() => {
    const out: number[] = [];
    for (let marca = 50; marca <= this.maximoEje(); marca += 50) out.push(marca);
    return out;
  });
  protected posicionX(valor: number): number {
    return MARGENES_GRAFICO.l + ((valor - this.minimoEje) / (this.maximoEje() - this.minimoEje)) * (ANCHO_GRAFICO - MARGENES_GRAFICO.l - MARGENES_GRAFICO.r);
  }
  protected posicionY(valor: number): number {
    return ANCHO_GRAFICO - MARGENES_GRAFICO.b - ((valor - this.minimoEje) / (this.maximoEje() - this.minimoEje)) * (ANCHO_GRAFICO - MARGENES_GRAFICO.t - MARGENES_GRAFICO.b);
  }

  /* ---- cambios de sensor ---- */
  /** Todos los cambios anotados, del más antiguo al más reciente. */
  private allSensorChanges(): SensorChange[] {
    const { sensors, sensorChangeTimes } = this.data.settings();
    return [...(sensors ?? [])].sort().map((date) => ({ date, time: sensorChangeTimes?.[date] ?? '' }));
  }

  protected addSensor(): void {
    const nuevoCambio: SensorChange = { date: this.newSensorDate(), time: this.newSensorTime() };
    const cambiosAnotados = this.allSensorChanges();
    if (!this.validateSensorChange(nuevoCambio, cambiosAnotados)) return;
    this.saveSensorChanges([...cambiosAnotados, nuevoCambio]);
    this.mensaje.set(`Cambio de sensor anotado el ${this.describe(nuevoCambio)}.`);
  }

  protected startEditingSensor(cambio: SensorChange): void {
    this.mensaje.set('');
    this.editedChangeDate.set(cambio.date);
    this.editedDate.set(cambio.date);
    this.editedTime.set(cambio.time);
  }

  protected cancelEditingSensor(): void {
    this.mensaje.set('');
    this.editedChangeDate.set('');
  }

  protected saveEditedSensor(): void {
    const cambioEditado: SensorChange = { date: this.editedDate(), time: this.editedTime() };
    const otrosCambios = this.allSensorChanges().filter((cambio) => cambio.date !== this.editedChangeDate());
    if (!this.validateSensorChange(cambioEditado, otrosCambios)) return;
    this.saveSensorChanges([...otrosCambios, cambioEditado]);
    this.editedChangeDate.set('');
    this.mensaje.set(`Cambio de sensor guardado: ${this.describe(cambioEditado)}.`);
  }

  protected removeSensor(fecha: string): void {
    if (!confirm(`¿Quitar el cambio de sensor del ${fecha}? Los pares de esos días dejarán de contar con su día de sensor.`)) return;
    this.saveSensorChanges(this.allSensorChanges().filter((cambio) => cambio.date !== fecha));
  }

  private describe(cambio: SensorChange): string {
    return cambio.time ? `${cambio.date} a las ${cambio.time}` : `${cambio.date} (sin hora)`;
  }

  /** Comprueba fecha y hora; si algo no vale, lo explica en el mensaje. La hora puede faltar en cambios antiguos que no se recuerden. */
  private validateSensorChange(cambio: SensorChange, otrosCambios: readonly SensorChange[]): boolean {
    this.mensaje.set('');
    const ahora = `${fechaDeHoy()} ${nowTime()}`;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cambio.date) || cambio.date > fechaDeHoy() || (cambio.time && !isValidTime(cambio.time)) || (cambio.time && `${cambio.date} ${cambio.time}` > ahora)) {
      this.mensaje.set('Elige una fecha y una hora válidas (no pueden ser futuras).');
      return false;
    }
    if (otrosCambios.some((otroCambio) => otroCambio.date === cambio.date)) {
      this.mensaje.set(`Ya hay un cambio de sensor anotado el ${cambio.date}: edítalo en la lista.`);
      return false;
    }
    return true;
  }

  private saveSensorChanges(cambios: readonly SensorChange[]): void {
    const sensors = cambios.map((cambio) => cambio.date).sort();
    const sensorChangeTimes = Object.fromEntries(cambios.filter((cambio) => cambio.time).map((cambio) => [cambio.date, cambio.time]));
    this.data.settings.update((ajustes) => ({ ...ajustes, sensors, sensorChangeTimes }));
    void this.data.saveSettings(this.data.settings());
    this.calib.recompute();
  }
}
