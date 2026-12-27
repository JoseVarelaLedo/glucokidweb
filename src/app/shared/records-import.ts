import { Component, inject, output, signal } from '@angular/core';
import { CalibrationService } from '../core/calibration.service';
import { DataService } from '../core/data.service';
import { dayMark } from '../core/glucose';
import { MAX_CSV_BYTES, decodeCsv } from '../core/libre-csv';
import { ResultadoLectura, construirDia, leerAnotaciones } from '../core/records-csv';
import { fechaDeHoy } from '../core/util';

interface Vista {
  nombreArchivo: string;
  lectura: ResultadoLectura;
  /** Días del archivo que ya tienen anotaciones en la aplicación. */
  conDatos: string[];
  /** Días del archivo sin anotaciones (se pueden importar sin riesgo). */
  vacios: string[];
}

const formatoDiaMesAnio = (fecha: string): string => `${fecha.slice(8, 10)}/${fecha.slice(5, 7)}/${fecha.slice(0, 4)}`;

/**
 * Importa anotaciones desde la plantilla de Excel guardada como CSV. Muestra una vista previa y, por defecto, solo importa los días que
 * aún no tienen anotaciones; los que ya tienen se saltan (se pueden reemplazar marcando la casilla, con confirmación).
 * No dispara avisos a los demás cuidadores: son anotaciones antiguas.
 */
@Component({
  selector: 'app-records-import',
  template: `
    <section class="card records-import">
      <h3>Importar anotaciones desde Excel</h3>
      <p class="muted small">
        Para pasar a la aplicación lo que se anotó en una hoja de cálculo: administraciones de insulina, comidas con sus raciones, fin de comida,
        mediciones intermedias (capilar o sensor) y actividad física. Descarga la
        <a href="plantilla-glucokid.xlsx" download>plantilla de Excel</a>, rellénala, guárdala como <strong>CSV (delimitado por comas o por punto y coma)</strong> y súbela aquí.
        Antes de importar se muestra una vista previa y no se toca nada de lo que ya hay anotado, salvo que lo indiques.
      </p>
      <div class="row gap">
        <label class="btn" for="records-file">Elegir archivo CSV…</label>
        <input id="records-file" class="sr-only" type="file" accept=".csv,text/csv,text/plain" [disabled]="busy()" (change)="onFile($event)" />
      </div>
      @if (error()) {
        <p class="error" role="alert">{{ error() }}</p>
      }
      @if (done()) {
        <p class="notice ok" role="status">{{ done() }}</p>
      }
      @if (vista(); as v) {
        <div class="io-preview" role="region" aria-label="Vista previa de la importación">
          <strong>{{ v.nombreArchivo }}</strong>
          <p>
            {{ v.lectura.filas }} filas · {{ v.lectura.dias.length + v.lectura.diasConError.length }} días:
            <strong>{{ v.vacios.length }}</strong> listos para importar, <strong>{{ v.conDatos.length }}</strong> ya tienen anotaciones,
            <strong>{{ v.lectura.diasConError.length }}</strong> con errores.
          </p>
          @if (v.lectura.alimentosDesconocidos.length) {
            <p class="muted small">
              Alimentos que no están en el catálogo (se guardan tal como están escritos y cuentan como se anotan):
              {{ v.lectura.alimentosDesconocidos.join(', ') }}.
            </p>
          }
          @if (v.conDatos.length) {
            <p class="muted small">
              Días que ya tienen anotaciones y <strong>no se tocarán</strong>: {{ lista(v.conDatos) }}.
            </p>
            <label class="check"><input type="checkbox" [checked]="reemplazar()" (change)="reemplazar.set(!reemplazar())" /> Reemplazar también esos días (se pierde lo que tengan anotado)</label>
          }
          @if (v.lectura.errores.length) {
            <p class="error small"><strong>{{ v.lectura.errores.length }} {{ v.lectura.errores.length === 1 ? 'error' : 'errores' }}</strong> (esos días no se importan):</p>
            <ul class="error small">
              @for (problema of v.lectura.errores.slice(0, 30); track $index) {
                <li>Fila {{ problema.fila }}{{ problema.fecha ? ' (' + formatoFecha(problema.fecha) + ')' : '' }}: {{ problema.mensaje }}</li>
              }
              @if (v.lectura.errores.length > 30) {
                <li>… y {{ v.lectura.errores.length - 30 }} más.</li>
              }
            </ul>
          }
          @if (v.lectura.avisos.length) {
            <details>
              <summary class="muted small">{{ v.lectura.avisos.length }} {{ v.lectura.avisos.length === 1 ? 'aviso' : 'avisos' }} (se importa igualmente)</summary>
              <ul class="muted small">
                @for (problema of v.lectura.avisos.slice(0, 50); track $index) {
                  <li>Fila {{ problema.fila }}{{ problema.fecha ? ' (' + formatoFecha(problema.fecha) + ')' : '' }}: {{ problema.mensaje }}</li>
                }
              </ul>
            </details>
          }
          <div class="row gap">
            <button type="button" class="btn primary" [disabled]="busy() || !aImportar().length" (click)="apply()">
              {{ busy() ? 'Importando…' : 'Importar ' + aImportar().length + (aImportar().length === 1 ? ' día' : ' días') }}
            </button>
            <button type="button" class="btn ghost" [disabled]="busy()" (click)="clear()">Cancelar</button>
          </div>
        </div>
      }
    </section>
  `,
})
export class RecordsImport {
  private readonly data = inject(DataService);
  private readonly calib = inject(CalibrationService);
  readonly imported = output<void>();

  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly done = signal('');
  protected readonly vista = signal<Vista | null>(null);
  protected readonly reemplazar = signal(false);
  protected readonly formatoFecha = formatoDiaMesAnio;

  protected clear(): void {
    this.vista.set(null);
    this.reemplazar.set(false);
  }

  protected lista(fechas: string[]): string {
    const mostradas = fechas.slice(0, 12).map(formatoDiaMesAnio).join(', ');
    return fechas.length > 12 ? `${mostradas} y ${fechas.length - 12} más` : mostradas;
  }

  /** Días que se importarán con la elección actual. */
  protected aImportar(): string[] {
    const v = this.vista();
    if (!v) return [];
    return this.reemplazar() ? [...v.vacios, ...v.conDatos].sort() : v.vacios;
  }

  protected async onFile(evento: Event): Promise<void> {
    const input = evento.target as HTMLInputElement;
    const archivo = input.files?.[0];
    input.value = ''; // permite elegir de nuevo el mismo archivo
    this.error.set('');
    this.done.set('');
    this.clear();
    if (!archivo) return;
    if (archivo.size > MAX_CSV_BYTES) {
      this.error.set('El archivo es demasiado grande.');
      return;
    }
    this.busy.set(true);
    try {
      const ajustes = this.data.settings();
      const lectura = leerAnotaciones(decodeCsv(await archivo.arrayBuffer()), { injections: ajustes.injections, foods: this.data.foods(), doseStep: ajustes.doseStep || 0.5, hoy: fechaDeHoy() });
      if (!lectura.dias.length && !lectura.errores.length) {
        this.error.set('El archivo no trae anotaciones que importar.');
        return;
      }
      // qué días tienen ya anotaciones (una lectura por día del archivo)
      const conDatos: string[] = [];
      const vacios: string[] = [];
      for (const dia of lectura.dias) (dayMark(await this.data.getDay(dia.date)).hasData ? conDatos : vacios).push(dia.date);
      this.vista.set({ nombreArchivo: archivo.name, lectura, conDatos, vacios });
    } catch (error) {
      this.error.set('No se ha podido leer el archivo. ' + (error instanceof Error ? error.message : ''));
    } finally {
      this.busy.set(false);
    }
  }

  protected async apply(): Promise<void> {
    const v = this.vista();
    if (!v || this.busy()) return;
    const fechas = new Set(this.aImportar());
    if (!fechas.size) return;
    const reemplazados = v.conDatos.filter((fecha) => fechas.has(fecha)).length;
    if (reemplazados && !confirm(`Se reemplazarán las anotaciones de ${reemplazados} ${reemplazados === 1 ? 'día' : 'días'} que ya tenían datos. ¿Continuar?`)) return;
    this.busy.set(true);
    this.error.set('');
    let guardados = 0;
    try {
      for (const importado of v.lectura.dias) {
        if (!fechas.has(importado.date)) continue;
        await this.data.saveDay(construirDia(await this.data.getDay(importado.date), importado));
        guardados++;
      }
      void this.calib.reload();
      this.done.set(`Importados ${guardados} ${guardados === 1 ? 'día' : 'días'}.`);
      this.clear();
      this.imported.emit();
    } catch (error) {
      this.error.set(`Se han guardado ${guardados} ${guardados === 1 ? 'día' : 'días'} antes de fallar. Puedes volver a intentarlo: los días ya importados se saltarán. ` + (error instanceof Error ? error.message : ''));
    } finally {
      this.busy.set(false);
    }
  }
}
