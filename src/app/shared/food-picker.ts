import { Component, ElementRef, OnDestroy, computed, effect, input, model, signal, viewChild } from '@angular/core';
import { FOOD_GROUPS } from '../core/defaults';
import { Food } from '../core/models';
import { formatearNumero } from '../core/util';

let nextId = 0;
const MAX_ROWS = 80;

const norm = (texto: string): string =>
  texto
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .trim();

type Row = { key: string; kind: 'group'; label: string } | { key: string; kind: 'food'; food: Food; idx: number };

/**
 * Selector de alimentos con búsqueda (tipo "chosen"): se escribe para filtrar y se elige de la lista.
 *  - Modo texto (registro): `value` es el NOMBRE; también admite alimentos que no estén en el catálogo.
 *  - Modo estricto (calculadora): `value` es el ID de un alimento del catálogo.
 * La lista se coloca con `position: fixed` para no quedar recortada por las tarjetas con `overflow: hidden`.
 */
@Component({
  selector: 'app-food-picker',
  template: `
    @if (touch()) {
      <select
        class="fp-native"
        [attr.id]="inputId() || null"
        [attr.aria-label]="inputId() ? null : ariaLabel()"
        (change)="onNative($any($event.target).value)"
      >
        <option value="" [selected]="!nativeValue()">{{ placeholder() }}</option>
        @for (grupo of nativeGroups(); track grupo.name) {
          <optgroup [label]="grupo.name">
            @for (alimento of grupo.foods; track alimento.id) {
              <option [value]="strict() ? alimento.id : alimento.name" [selected]="nativeValue() === (strict() ? alimento.id : alimento.name)">{{ alimento.name }} · {{ hint(alimento) }}</option>
            }
          </optgroup>
        }
        @if (!strict()) {
          <option value="__other" [selected]="nativeValue() === '__other'">Otro alimento (escribir)…</option>
        }
      </select>
      @if (isOther()) {
        <input
          #other
          type="text"
          class="fp-other"
          autocomplete="off"
          autocapitalize="sentences"
          placeholder="Nombre del alimento"
          aria-label="Nombre del alimento"
          [value]="value()"
          (input)="onOther($any($event.target).value)"
        />
      }
    } @else {
    <input
      #box
      type="text"
      role="combobox"
      autocomplete="off"
      autocapitalize="off"
      spellcheck="false"
      aria-autocomplete="list"
      [attr.id]="inputId() || null"
      [attr.aria-label]="inputId() ? null : ariaLabel()"
      [attr.aria-expanded]="isOpen()"
      [attr.aria-controls]="uid + '-list'"
      [attr.aria-activedescendant]="isOpen() && active() >= 0 ? uid + '-o' + active() : null"
      [placeholder]="placeholder()"
      [value]="text()"
      (focus)="openList()"
      (click)="openList()"
      (input)="onInput($any($event.target).value)"
      (keydown)="onKey($event)"
      (blur)="onBlur()"
    />
    @if (isOpen() && pos(); as posicion) {
      <ul
        class="fp-list"
        role="listbox"
        [attr.id]="uid + '-list'"
        [style.left.px]="posicion.left"
        [style.width.px]="posicion.width"
        [style.top.px]="posicion.top"
        [style.bottom.px]="posicion.bottom"
        [style.max-height.px]="posicion.maxH"
      >
        @for (fila of rows(); track fila.key) {
          @if (fila.kind === 'group') {
            <li class="fp-group" role="presentation">{{ fila.label }}</li>
          } @else {
            <li
              role="option"
              class="fp-opt"
              [attr.id]="uid + '-o' + fila.idx"
              [class.active]="fila.idx === active()"
              [class.selected]="isSelected(fila.food)"
              [attr.aria-selected]="isSelected(fila.food)"
              (pointerdown)="pick(fila.food, $event)"
              (mousemove)="active.set(fila.idx)"
            >
              <span class="fp-name">{{ fila.food.name }}</span>
              <small>{{ hint(fila.food) }}</small>
            </li>
          }
        }
        @if (!count()) {
          <li class="fp-empty" role="presentation">
            {{ strict() ? 'Ningún alimento coincide.' : 'Sin coincidencias: se guardará con el nombre que escribas.' }}
          </li>
        } @else if (more() > 0) {
          <li class="fp-empty" role="presentation">y {{ more() }} más: sigue escribiendo para acotar.</li>
        }
      </ul>
    }
    }
  `,
  styles: [
    `
      :host {
        display: block;
        min-width: 0;
      }
      .fp-native {
        width: 100%;
        min-width: 0;
        text-overflow: ellipsis;
      }
      .fp-other {
        width: 100%;
        margin-top: 6px;
      }
      .fp-list {
        position: fixed;
        z-index: 80;
        margin: 0;
        padding: 4px;
        list-style: none;
        overflow-y: auto;
        overscroll-behavior: contain;
        background: var(--surface);
        border: 1.5px solid var(--accent);
        border-radius: 12px;
        box-shadow: 0 10px 30px rgb(0 0 0 / 22%);
      }
      .fp-group {
        padding: 8px 10px 2px;
        font-size: 0.72rem;
        font-weight: 800;
        letter-spacing: 0.04em;
        text-transform: uppercase;
        color: var(--muted);
      }
      .fp-opt {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        min-height: 44px;
        padding: 6px 10px;
        border-radius: 8px;
        cursor: pointer;
        color: var(--text);
      }
      .fp-opt.active {
        background: var(--accent-soft);
      }
      .fp-opt.selected .fp-name {
        font-weight: 800;
        color: var(--accent);
      }
      .fp-opt small {
        flex: none;
        color: var(--muted);
        white-space: nowrap;
      }
      .fp-empty {
        padding: 10px;
        font-size: 0.9rem;
        color: var(--muted);
      }
    `,
  ],
})
export class FoodPicker implements OnDestroy {
  readonly foods = input.required<Food[]>();
  readonly gramsPerRation = input(10);
  /** true: `value` es el id de un alimento del catálogo; false: es el nombre (texto libre admitido). */
  readonly strict = input(false);
  readonly inputId = input('');
  readonly ariaLabel = input('Alimento');
  readonly placeholder = input('Alimento');
  readonly value = model<string>('');

  protected readonly uid = `fp${nextId++}`;
  private readonly boxRef = viewChild<ElementRef<HTMLInputElement>>('box');
  private readonly otherRef = viewChild<ElementRef<HTMLInputElement>>('other');
  private get campoTexto(): { nativeElement: HTMLInputElement } {
    return this.boxRef() ?? { nativeElement: document.createElement('input') };
  }

  /**
   * En móviles y tabletas (puntero táctil) se usa el selector nativo del sistema, que es lo más cómodo y fiable
   * (rueda en iOS, lista a pantalla completa en Android). En ordenador, el desplegable con búsqueda.
   */
  protected readonly touch = signal(
    typeof matchMedia === 'function' && matchMedia('(hover: none) and (pointer: coarse)').matches,
  );
  private readonly forcedOther = signal(false);
  /** En el selector nativo: «Otro alimento» (nombre libre) si se ha elegido, o si el valor no está en el catálogo. */
  protected readonly isOther = computed(() => {
    if (this.strict()) return false;
    if (this.forcedOther()) return true;
    const valor = this.value().trim();
    return valor !== '' && !this.foods().some((alimento) => norm(alimento.name) === norm(valor));
  });
  protected readonly nativeValue = computed(() => {
    if (this.isOther()) return '__other';
    const valor = this.value();
    if (this.strict()) return this.foods().some((alimento) => alimento.id === valor) ? valor : '';
    return this.foods().find((alimento) => norm(alimento.name) === norm(valor))?.name ?? '';
  });
  protected readonly nativeGroups = computed(() => {
    const by = new Map<string, Food[]>();
    for (const alimento of this.foods()) by.set(alimento.group, [...(by.get(alimento.group) ?? []), alimento]);
    return [...by.entries()]
      .sort((primero, segundo) => this.groupOrder(primero[0]) - this.groupOrder(segundo[0]))
      .map(([name, foods]) => ({ name, foods: [...foods].sort((primero, segundo) => primero.name.localeCompare(segundo.name, 'es')) }));
  });

  protected onNative(valor: string): void {
    if (valor === '__other') {
      this.forcedOther.set(true);
      if (this.foods().some((alimento) => norm(alimento.name) === norm(this.value()))) this.value.set('');
      queueMicrotask(() => this.otherRef()?.nativeElement.focus());
      return;
    }
    this.forcedOther.set(false);
    this.value.set(valor);
  }

  protected onOther(texto: string): void {
    this.forcedOther.set(true); // así el campo no desaparece si lo escrito coincide con un alimento
    this.value.set(texto);
  }

  protected readonly text = signal('');
  private readonly filter = signal('');
  protected readonly isOpen = signal(false);
  protected readonly active = signal(-1);
  protected readonly pos = signal<{ left: number; width: number; top: number | null; bottom: number | null; maxH: number } | null>(null);

  private readonly groupOrder = (grupo: string) => {
    const indice = (FOOD_GROUPS as readonly string[]).indexOf(grupo);
    return indice < 0 ? 99 : indice;
  };

  /** Alimentos que cumplen el filtro, ordenados (los que empiezan por lo escrito, primero). */
  private readonly matches = computed<Food[]>(() => {
    const consulta = norm(this.filter());
    const all = this.foods();
    if (!consulta) {
      return [...all].sort(
        (primero, segundo) => this.groupOrder(primero.group) - this.groupOrder(segundo.group) || primero.name.localeCompare(segundo.name, 'es'),
      );
    }
    const hits = all.filter((alimento) => norm(alimento.name).includes(consulta));
    return hits.sort((primero, segundo) => {
      const prioridadPrimero = norm(primero.name).startsWith(consulta) ? 0 : 1;
      const prioridadSegundo = norm(segundo.name).startsWith(consulta) ? 0 : 1;
      return prioridadPrimero - prioridadSegundo || primero.name.localeCompare(segundo.name, 'es');
    });
  });

  protected readonly count = computed(() => Math.min(this.matches().length, MAX_ROWS));
  protected readonly more = computed(() => Math.max(0, this.matches().length - MAX_ROWS));

  /** Filas de la lista: con el filtro vacío se agrupan por grupo de alimentos. */
  protected readonly rows = computed<Row[]>(() => {
    const list = this.matches().slice(0, MAX_ROWS);
    const grouped = !this.filter().trim();
    const out: Row[] = [];
    let last = '';
    list.forEach((food, indice) => {
      if (grouped && food.group !== last) {
        last = food.group;
        out.push({ key: 'g:' + food.group, kind: 'group', label: food.group });
      }
      out.push({ key: food.id, kind: 'food', food, idx: indice });
    });
    return out;
  });

  private listener = (): void => this.place();

  constructor() {
    // El texto que se ve sigue al valor (y al catálogo, por si carga después)
    effect(() => {
      const valor = this.value();
      const foods = this.foods();
      const next = this.strict() ? (foods.find((alimento) => alimento.id === valor)?.name ?? '') : valor;
      if (next !== this.text()) this.text.set(next);
    });
  }

  ngOnDestroy(): void {
    this.detach();
  }

  protected hint(alimento: Food): string {
    return alimento.carbsPer100g > 0 ? `1 ración = ${formatearNumero((this.gramsPerRation() * 100) / alimento.carbsPer100g, 0)} g` : 'sin hidratos';
  }

  protected isSelected(alimento: Food): boolean {
    return this.strict() ? this.value() === alimento.id : norm(this.value()) === norm(alimento.name);
  }

  /* ------------------------- apertura y posición ------------------------- */

  protected openList(): void {
    if (this.isOpen()) return;
    // En modo estricto, con un alimento ya elegido se enseña la lista completa; en modo texto, lo que coincide con lo escrito.
    this.filter.set(this.strict() ? '' : this.text());
    this.isOpen.set(true);
    this.active.set(this.firstActive());
    this.place();
    window.addEventListener('scroll', this.listener, true);
    window.addEventListener('resize', this.listener);
    window.visualViewport?.addEventListener('resize', this.listener);
  }

  private closeList(): void {
    this.isOpen.set(false);
    this.detach();
  }

  private detach(): void {
    window.removeEventListener('scroll', this.listener, true);
    window.removeEventListener('resize', this.listener);
    window.visualViewport?.removeEventListener('resize', this.listener);
  }

  private firstActive(): number {
    const indiceSeleccionado = this.matches().slice(0, MAX_ROWS).findIndex((alimento) => this.isSelected(alimento));
    return indiceSeleccionado >= 0 ? indiceSeleccionado : this.matches().length ? 0 : -1;
  }

  /** Coloca la lista junto al campo: debajo si cabe y, si no, encima. */
  private place(): void {
    if (!this.isOpen()) return;
    const rectangulo = this.campoTexto.nativeElement.getBoundingClientRect();
    const altoVisible = window.visualViewport?.height ?? window.innerHeight;
    const below = altoVisible - rectangulo.bottom - 12;
    const above = rectangulo.top - 12;
    const wanted = 300;
    // La lista puede ser más ancha que el campo (nombre + equivalencia), sin salirse de la pantalla
    const anchoVisible = window.visualViewport?.width ?? window.innerWidth;
    const width = Math.min(Math.max(rectangulo.width, 280), anchoVisible - 16);
    const left = Math.max(8, Math.min(rectangulo.left, anchoVisible - width - 8));
    if (below >= Math.min(wanted, 200) || below >= above) {
      this.pos.set({ left, width, top: rectangulo.bottom + 4, bottom: null, maxH: Math.max(120, Math.min(wanted, below)) });
    } else {
      this.pos.set({ left, width, top: null, bottom: window.innerHeight - rectangulo.top + 4, maxH: Math.max(120, Math.min(wanted, above)) });
    }
    const elementoCampo = this.campoTexto.nativeElement;
    if (rectangulo.bottom < 0 || rectangulo.top > altoVisible) elementoCampo.blur(); // el campo salió de la pantalla al hacer scroll
  }

  /* ------------------------- eventos ------------------------- */

  protected onInput(texto: string): void {
    this.text.set(texto);
    this.filter.set(texto);
    if (!this.strict()) this.value.set(texto);
    if (!this.isOpen()) this.openList();
    this.active.set(this.matches().length ? 0 : -1);
    this.place();
  }

  protected onKey(evento: KeyboardEvent): void {
    const cantidad = this.count();
    switch (evento.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        evento.preventDefault();
        if (!this.isOpen()) {
          this.openList();
          return;
        }
        if (!cantidad) return;
        const sentido = evento.key === 'ArrowDown' ? 1 : -1;
        this.active.set((this.active() + sentido + cantidad) % cantidad);
        queueMicrotask(() =>
          document.getElementById(`${this.uid}-o${this.active()}`)?.scrollIntoView({ block: 'nearest' }),
        );
        return;
      }
      case 'Enter': {
        const alimento = this.matches()[this.active()];
        if (this.isOpen() && alimento) {
          evento.preventDefault();
          this.choose(alimento);
        }
        return;
      }
      case 'Escape':
        if (this.isOpen()) {
          evento.preventDefault();
          this.closeList();
        }
        return;
      case 'Tab':
        this.closeList();
        return;
    }
  }

  protected onBlur(): void {
    this.closeList();
    if (this.strict()) {
      // en modo estricto el campo solo puede mostrar un alimento del catálogo (o estar vacío)
      if (!this.text().trim()) this.value.set('');
      else this.text.set(this.foods().find((alimento) => alimento.id === this.value())?.name ?? '');
    }
  }

  protected pick(alimento: Food, evento: Event): void {
    evento.preventDefault(); // mantiene el foco: así no se cierra la lista antes de elegir
    this.choose(alimento);
    this.campoTexto.nativeElement.blur();
  }

  private choose(alimento: Food): void {
    this.text.set(alimento.name);
    this.value.set(this.strict() ? alimento.id : alimento.name);
    this.closeList();
  }
}
