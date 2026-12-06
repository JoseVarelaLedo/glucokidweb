import { Injectable, effect, signal } from '@angular/core';

export type LayoutMode = 'mobile' | 'desktop';
const CLAVE_VISTA = 'glucokid:layout';

/** Vista móvil por defecto, con interruptor a vista de ordenador. */
@Injectable({ providedIn: 'root' })
export class LayoutService {
  readonly mode = signal<LayoutMode>(this.load());

  constructor() {
    effect(() => {
      const modo = this.mode();
      document.documentElement.dataset['layout'] = modo;
      try {
        localStorage.setItem(CLAVE_VISTA, modo);
      } catch {
        /* sin almacenamiento: no pasa nada */
      }
    });
  }

  toggle(): void {
    this.mode.update((modoActual) => (modoActual === 'mobile' ? 'desktop' : 'mobile'));
  }

  private load(): LayoutMode {
    try {
      return localStorage.getItem(CLAVE_VISTA) === 'desktop' ? 'desktop' : 'mobile';
    } catch {
      return 'mobile';
    }
  }
}
