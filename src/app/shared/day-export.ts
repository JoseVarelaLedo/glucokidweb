import { Component, computed, effect, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { DataService } from '../core/data.service';
import { fechaLargaDelDia, resumirDiaEnTexto } from '../core/day-text';
import { DayRecord } from '../core/models';

/**
 * «Exportar día»: enseña el resumen en texto plano y lo entrega a los mecanismos del propio sistema (menú de compartir,
 * portapapeles, archivo o impresora). La aplicación no conoce a qué programa ni a quién se envía.
 */
@Component({
  selector: 'app-day-export',
  imports: [FormsModule],
  template: `
    <button type="button" class="btn big" (click)="alternarPanel()" [attr.aria-expanded]="panelAbierto()">
      {{ panelAbierto() ? 'Cerrar la exportación' : 'Exportar día' }}
    </button>
    @if (panelAbierto()) {
      <section class="card exportar-dia" aria-label="Exportar día">
        @if (hayAnotaciones()) {
          <label for="texto-exportado">Texto que se va a enviar <small>(puedes retocarlo; el registro no cambia)</small></label>
          <textarea id="texto-exportado" rows="14" spellcheck="false" [ngModel]="textoExportado()" (ngModelChange)="textoExportado.set($event)"></textarea>
          <div class="actions">
            @if (sistemaPuedeCompartir) {
              <button type="button" class="btn primary" (click)="compartirConElSistema()">Compartir…</button>
            }
            <button type="button" class="btn" (click)="copiarAlPortapapeles()">Copiar</button>
            <button type="button" class="btn" (click)="guardarComoArchivoDeTexto()">Guardar .txt</button>
            <button type="button" class="btn" (click)="imprimirTexto()">Imprimir</button>
          </div>
          @if (!sistemaPuedeCompartir) {
            <p class="muted small">Este navegador no ofrece el menú de compartir del sistema: copia el texto o guárdalo para enviarlo.</p>
          }
          <p class="muted small">Contiene datos de salud: compártelo solo con personas de confianza. No incluye el nombre de la persona.</p>
          @if (mensajeResultado()) {
            <p class="notice ok" role="status">{{ mensajeResultado() }}</p>
          }
          @if (mensajeError()) {
            <p class="error" role="alert">{{ mensajeError() }}</p>
          }
        } @else {
          <p class="muted">No hay nada anotado este día.</p>
        }
      </section>
    }
  `,
})
export class DayExport {
  private readonly data = inject(DataService);
  readonly day = input.required<DayRecord>();

  protected readonly panelAbierto = signal(false);
  protected readonly hayAnotaciones = signal(false);
  protected readonly textoExportado = signal('');
  protected readonly mensajeResultado = signal('');
  protected readonly mensajeError = signal('');
  /** Firefox de escritorio y las páginas sin HTTPS no lo ofrecen. */
  protected readonly sistemaPuedeCompartir = typeof navigator.share === 'function';

  private readonly fechaDelDia = computed(() => this.day().date);

  constructor() {
    // al pasar a otro día se cierra, para no enviar por error el texto del anterior
    effect(() => {
      this.fechaDelDia();
      this.panelAbierto.set(false);
    });
  }

  /** El texto se genera al abrir, con lo anotado en ese momento. */
  protected alternarPanel(): void {
    if (!this.panelAbierto()) {
      const resumen = resumirDiaEnTexto(this.day(), this.data.foods());
      this.hayAnotaciones.set(resumen !== '');
      this.textoExportado.set(resumen);
      this.limpiarMensajes();
    }
    this.panelAbierto.update((abierto) => !abierto);
  }

  protected async compartirConElSistema(): Promise<void> {
    this.limpiarMensajes();
    try {
      // el título lo usan algunas aplicaciones, como el correo, para el asunto
      await navigator.share({ title: `Resumen del día · ${fechaLargaDelDia(this.day().date)}`, text: this.textoExportado() });
    } catch (error) {
      const canceladoPorLaPersona = error instanceof DOMException && error.name === 'AbortError';
      if (!canceladoPorLaPersona) this.mensajeError.set('No se ha podido abrir el menú de compartir: copia el texto o guárdalo.');
    }
  }

  protected async copiarAlPortapapeles(): Promise<void> {
    this.limpiarMensajes();
    try {
      await navigator.clipboard.writeText(this.textoExportado());
      this.mensajeResultado.set('Texto copiado.');
    } catch {
      this.mensajeError.set('No se ha podido copiar automáticamente: selecciona el texto y cópialo a mano.');
    }
  }

  protected guardarComoArchivoDeTexto(): void {
    this.limpiarMensajes();
    // marca UTF-8 y saltos de línea de Windows: así cualquier editor muestra bien las tildes, las flechas y las líneas
    const contenidoArchivo = '\uFEFF' + this.textoExportado().replace(/\r?\n/g, '\r\n');
    const enlaceDescarga = document.createElement('a');
    enlaceDescarga.href = URL.createObjectURL(new Blob([contenidoArchivo], { type: 'text/plain;charset=utf-8' }));
    enlaceDescarga.download = `glucokid-dia-${this.day().date}.txt`;
    document.body.appendChild(enlaceDescarga);
    enlaceDescarga.click();
    enlaceDescarga.remove();
    setTimeout(() => URL.revokeObjectURL(enlaceDescarga.href), 2000);
    this.mensajeResultado.set('Archivo de texto descargado.');
  }

  /** Imprime solo el texto: se añade a la página mientras dura la impresión y los estilos ocultan todo lo demás. */
  protected imprimirTexto(): void {
    this.limpiarMensajes();
    const hojaImpresa = document.createElement('pre');
    hojaImpresa.className = 'hoja-dia-exportado';
    hojaImpresa.textContent = this.textoExportado();
    document.body.appendChild(hojaImpresa);
    window.addEventListener('afterprint', () => hojaImpresa.remove(), { once: true });
    window.print();
  }

  private limpiarMensajes(): void {
    this.mensajeResultado.set('');
    this.mensajeError.set('');
  }
}
