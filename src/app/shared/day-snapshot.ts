import { NgTemplateOutlet } from '@angular/common';
import { Component, inject, input, output } from '@angular/core';
import { DataService } from '../core/data.service';
import { mealRations } from '../core/predict';
import { Activity, ARROWS, DayRecord, ExtraReading, Meal, Reading } from '../core/models';
import { PRE_ID } from '../core/defaults';
import { formatearNumero } from '../core/util';
import { DayCurve } from './day-curve';
import { GlucoseBadge } from './glucose-badge';

const ARROW_SYMBOL: Record<string, string> = { up: '↑', upRight: '↗', flat: '→', downRight: '↘', down: '↓' };

/**
 * Instantánea de solo lectura de un día cerrado: mediciones, comidas, administraciones de insulina,
 * anotaciones e incidencias, actividad física y curva de glucemia.
 */
@Component({
  selector: 'app-day-snapshot',
  imports: [NgTemplateOutlet, GlucoseBadge, DayCurve],
  template: `
    <ng-template #rd let-r let-label="label">
      @if (r.value !== null || r.time) {
        <span class="snap-reading">
          @if (r.time) { <span class="mono">{{ r.time }}</span> }
          @if (r.value !== null) {
            <strong>{{ r.value }} mg/dL</strong>
          } @else {
            <span class="muted">sin valor</span>
          }
          @if (r.arrow) { <span class="snap-arrow" [title]="arrowLabel(r.arrow)" [attr.aria-label]="arrowLabel(r.arrow)">{{ arrow(r.arrow) }}</span> }
          @if (label) { <span class="muted small">{{ label }}</span> }
        </span>
        <app-glucose-badge [value]="r.value" [arrow]="r.arrow" [hint]="false" />
      } @else {
        <span class="muted">Sin registrar</span>
      }
    </ng-template>

    <section class="card snap-banner" role="status">
      <div>
        <strong>🔒 Día cerrado · solo lectura</strong>
        <p class="muted small">Es una instantánea de lo que se registró este día; ya no se puede modificar.</p>
      </div>
      @if (canUnlock()) {
        <button type="button" class="btn small ghost" (click)="unlock.emit()">Editar de todos modos</button>
      }
    </section>

    @if (!hasData()) {
      <p class="muted center pad">No hay registros en este día.</p>
    }

    @for (extra of preExtras(); track extra.id) {
      <div class="card snap-extra">
        <strong>Medición de madrugada / antes del desayuno</strong>
        <span class="muted small">{{ extra.source === 'capilar' ? 'Capilar' : 'Monitor' }}</span>
        <div class="snap-reading-line"><ng-container *ngTemplateOutlet="rd; context: { $implicit: extra }" /></div>
        @if (extra.extraRations) {
          <p class="small">Raciones adicionales: <strong>{{ formatoNumero(extra.extraRations) }}</strong></p>
        }
        @if (extra.note) {
          <p class="snap-note">{{ extra.note }}</p>
        }
      </div>
    }

    @for (comida of shownMeals(); track comida.injectionId) {
      <article class="card snap-meal">
        <header>
          <strong>{{ comida.name }}</strong>
          <span class="chips">
            @if (comida.before.units !== null) {
              <span class="chip">{{ formatoNumero(comida.before.units) }} U {{ comida.kind === 'lenta' ? 'lenta' : 'rápida' }}</span>
            }
          </span>
        </header>

        <dl class="snap-lines">
          <div>
            <dt>{{ comida.kind === 'lenta' ? 'Administración' : 'Antes de comer' }}</dt>
            <dd><ng-container *ngTemplateOutlet="rd; context: { $implicit: comida.before }" /></dd>
          </div>

          @if (comida.kind === 'rapida') {
            <div>
              <dt>Comida</dt>
              <dd>
                @if (comida.foodTime) { <span class="mono">{{ comida.foodTime }}</span> }
                @if (comida.items.length) {
                  <ul class="snap-items">
                    @for (alimentoComida of comida.items; track alimentoComida.id) {
                      <li>
                        {{ alimentoComida.name || 'Sin nombre' }}
                        @if (alimentoComida.rations !== null && alimentoComida.rations !== undefined) {
                          <span class="muted"> · {{ rationLabel(alimentoComida.rations) }}</span>
                        } @else if (alimentoComida.quantity) {
                          <span class="muted"> · {{ alimentoComida.quantity }}</span>
                        }
                      </li>
                    }
                  </ul>
                  @if (rations(comida) > 0) {
                    <p class="muted small">Total anotado: {{ formatoNumero(rations(comida)) }} raciones (≈ {{ formatoNumero(rations(comida) * gramosPorRacion(), 0) }} g de hidratos).</p>
                  }
                } @else {
                  <span class="muted">Sin alimentos anotados</span>
                }
              </dd>
            </div>
            <div>
              <dt>Al terminar</dt>
              <dd><ng-container *ngTemplateOutlet="rd; context: { $implicit: comida.after }" /></dd>
            </div>
          }
        </dl>

        @for (extra of extrasFor(comida); track extra.id) {
          <div class="snap-extra">
            <strong>Medición post {{ comida.name.toLowerCase() }}</strong>
            <span class="muted small">{{ extra.source === 'capilar' ? 'Capilar' : 'Monitor' }}</span>
            <div class="snap-reading-line"><ng-container *ngTemplateOutlet="rd; context: { $implicit: extra }" /></div>
            @if (extra.extraRations) {
              <p class="small">Raciones adicionales: <strong>{{ formatoNumero(extra.extraRations) }}</strong></p>
            }
            @if (extra.note) {
              <p class="snap-note">{{ extra.note }}</p>
            }
          </div>
        }
      </article>
    }

    @if (day().activities.length) {
      <section class="activities">
        <h3>Actividad física</h3>
        @for (actividad of day().activities; track actividad.id) {
          <article class="card snap-meal">
            <header>
              <strong>{{ actividad.type || 'Actividad' }}</strong>
              <span class="chip"><span class="mono">{{ actividad.start || '—' }}</span>&nbsp;–&nbsp;<span class="mono">{{ actividad.end || '—' }}</span></span>
            </header>
            <dl class="snap-lines">
              <div>
                <dt>Antes</dt>
                <dd><ng-container *ngTemplateOutlet="rd; context: { $implicit: noTime(actividad.before) }" /></dd>
              </div>
              <div>
                <dt>Al terminar</dt>
                <dd><ng-container *ngTemplateOutlet="rd; context: { $implicit: noTime(actividad.after) }" /></dd>
              </div>
              @if (actividad.supplemented) {
                <div>
                  <dt>Suplemento</dt>
                  <dd>{{ actividad.supplementDetail || 'Sí, sin detalle' }}</dd>
                </div>
              }
              @if (actividad.incident) {
                <div>
                  <dt>Incidencias</dt>
                  <dd class="snap-note">{{ actividad.incident }}</dd>
                </div>
              }
            </dl>
          </article>
        }
      </section>
    }

    <app-day-curve [day]="day()" />
  `,
})
export class DaySnapshot {
  private readonly data = inject(DataService);
  readonly day = input.required<DayRecord>();
  readonly gramsPerRation = input(10);
  /** Solo los administradores pueden reabrir un día cerrado. */
  readonly canUnlock = input(false);
  readonly unlock = output<void>();

  protected readonly formatoNumero = formatearNumero;

  protected gramosPorRacion(): number {
    return this.gramsPerRation() || 10;
  }

  protected arrow(flecha: string): string {
    return ARROW_SYMBOL[flecha] ?? '';
  }
  protected arrowLabel(flecha: string): string {
    return ARROWS.find((datosFlecha) => datosFlecha.key === flecha)?.label ?? '';
  }

  /** Las actividades guardan su hora en el intervalo, no en la lectura. */
  protected noTime(lectura: Reading): Reading {
    return { ...lectura, time: '' };
  }

  protected rationLabel(cantidadRaciones: number): string {
    const whole = Math.floor(cantidadRaciones);
    const half = cantidadRaciones - whole === 0.5;
    if (!half && cantidadRaciones !== whole) return `${formatearNumero(cantidadRaciones, 2)} raciones`;
    const texto = cantidadRaciones === 0 ? '0' : half ? (whole ? `${whole}½` : '½') : `${whole}`;
    return `${texto} ${cantidadRaciones === 1 ? 'ración' : 'raciones'}`;
  }

  /** Raciones de hidratos (los alimentos sin hidratos no suman). */
  protected rations(comida: Meal): number {
    return mealRations(comida, this.data.foods());
  }

  protected preExtras(): ExtraReading[] {
    return this.day()
      .extras.filter((lecturaExtra) => lecturaExtra.afterInjectionId === PRE_ID)
      .sort((primero, segundo) => (primero.time || '99:99').localeCompare(segundo.time || '99:99'));
  }

  protected extrasFor(comida: Meal): ExtraReading[] {
    return this.day()
      .extras.filter((lecturaExtra) => lecturaExtra.afterInjectionId === comida.injectionId)
      .sort((primero, segundo) => (primero.time || '99:99').localeCompare(segundo.time || '99:99'));
  }

  private used(comida: Meal): boolean {
    return (
      comida.before.value !== null ||
      !!comida.before.time ||
      comida.before.units !== null ||
      comida.after.value !== null ||
      !!comida.foodTime ||
      comida.items.length > 0 ||
      this.extrasFor(comida).length > 0
    );
  }

  /** Se ocultan las comidas opcionales que no se usaron. */
  protected shownMeals(): Meal[] {
    return this.day().meals.filter((comida) => !comida.optional || this.used(comida));
  }

  protected hasData(): boolean {
    const dia = this.day();
    return dia.meals.some((comida) => this.used(comida)) || dia.activities.length > 0 || dia.extras.length > 0 || !!dia.sensor?.length;
  }
}

export type { Activity };
