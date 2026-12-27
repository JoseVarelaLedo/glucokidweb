import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { CalcRow, CalcService } from '../../core/calc.service';
import { DataService } from '../../core/data.service';
import { CalcLine, CalcResult, DoseResult, RuleOf50, carbsFor, computeDose, ruleOf50 } from '../../core/dose';
import { planTotal } from '../../core/defaults';
import { planCarbs } from '../../core/predict';
import { Food } from '../../core/models';
import { FoodPicker } from '../../shared/food-picker';
import { dayEvents, insulinaActivaEn, correctionUnits, horaAMinutos } from '../../core/predict';
import { formatearNumero, nowTime, fechaDeHoy } from '../../core/util';

@Component({
  selector: 'app-calculadora',
  imports: [FormsModule, RouterLink, FoodPicker],
  templateUrl: './calculadora.html',
})
export class Calculadora implements OnInit {
  protected readonly data = inject(DataService);
  protected readonly calc = inject(CalcService);
  protected readonly formatearNumero = formatearNumero;

  protected readonly groups = computed(() => {
    const porGrupo = new Map<string, Food[]>();
    for (const alimento of this.data.foods()) {
      const list = porGrupo.get(alimento.group) ?? [];
      list.push(alimento);
      porGrupo.set(alimento.group, list);
    }
    return [...porGrupo.entries()].map(([name, foods]) => ({
      name,
      foods: [...foods].sort((primero, segundo) => primero.name.localeCompare(segundo.name, 'es')),
    }));
  });

  protected targetId = this.rapidas()[0]?.id ?? '';
  /** Insulina rápida aún activa hoy (U), para avisar de acumulación al corregir. */
  protected readonly iobNow = signal<number | null>(null);

  async ngOnInit(): Promise<void> {
    try {
      const day = await this.data.getDay(fechaDeHoy());
      const eventos = dayEvents(day, this.data.settings(), this.data.foods());
      const minutoActual = horaAMinutos(nowTime());
      if (minutoActual !== null) this.iobNow.set(insulinaActivaEn(eventos, minutoActual, this.data.settings()));
    } catch {
      this.iobNow.set(null);
    }
  }

  /* ---------- corrección de hiperglucemia ---------- */

  protected targetValue(): number {
    return this.calc.target() ?? this.data.settings().targetGlucose ?? 150;
  }

  protected factorSensibilidad(): number {
    const valor = this.data.settings().isf;
    return valor && valor > 0 ? valor : 0;
  }

  /** null si faltan datos. */
  protected correction() {
    const glucosaActual = this.calc.current();
    if (glucosaActual === null || glucosaActual === undefined || Number.isNaN(glucosaActual) || glucosaActual <= 0 || !this.factorSensibilidad()) return null;
    return correctionUnits(glucosaActual, this.targetValue(), this.factorSensibilidad());
  }
  protected readonly message = signal('');
  protected readonly incomplete = signal(0);

  protected rapidas() {
    return this.data.settings().injections.filter((administracion) => administracion.kind === 'rapida');
  }

  private food(id: string): Food | undefined {
    return this.data.foods().find((alimento) => alimento.id === id);
  }

  protected rowCarbs(fila: CalcRow): number | null {
    const alimento = this.food(fila.foodId);
    if (!alimento || fila.grams === null || fila.grams < 0) return null;
    return carbsFor(alimento.carbsPer100g, fila.grams);
  }

  /** Cambia si se tocan ingredientes, pesos o la relación configurada tras calcular. */
  private signature(): string {
    const ajustes = this.data.settings();
    return JSON.stringify([
      this.calc.rows().map((fila) => [fila.foodId, fila.grams]),
      ajustes.gramsPerRation,
      ajustes.unitsPerRation,
      ajustes.doseStep,
      this.data.foods().map((alimento) => alimento.carbsPer100g),
    ]);
  }

  protected stale(): boolean {
    return this.calc.result() !== null && this.calc.snapshot !== this.signature();
  }

  /** Líneas válidas de los ingredientes y cuántas filas están a medias. */
  private buildLines(): { lines: CalcLine[]; skipped: number } {
    const lines: CalcLine[] = [];
    let skipped = 0;
    for (const fila of this.calc.rows()) {
      const alimento = this.food(fila.foodId);
      if (!alimento || fila.grams === null || fila.grams < 0) {
        if (alimento || fila.grams !== null) skipped++; // fila a medias (las totalmente vacías no cuentan)
        continue;
      }
      lines.push({ name: alimento.name, grams: fila.grams, carbs: carbsFor(alimento.carbsPer100g, fila.grams) });
    }
    return { lines, skipped };
  }

  /**
   * Pestaña «Regla del 50»: la relación sale de la dosis diaria total de Ajustes (rápida + lenta), no de «Unidades por ración».
   * Se calcula al momento con los ingredientes de la pestaña Comida y se compara con la dosis de la relación de Ajustes.
   */
  protected ruleResult(): { rule: RuleOf50 | null; carbs: number; rations: number; byRule: DoseResult | null; byAjustes: DoseResult | null; incomplete: number; differs: boolean } {
    const ajustes = this.data.settings();
    const rule = ruleOf50(ajustes.dailyRapid, ajustes.dailyLenta, ajustes.gramsPerRation);
    const { lines, skipped } = this.buildLines();
    const carbs = lines.reduce((acumulado, linea) => acumulado + linea.carbs, 0);
    const byRule = rule && lines.length ? computeDose(carbs, { ...ajustes, unitsPerRation: rule.unitsPerRation }) : null;
    const byAjustes = lines.length ? computeDose(carbs, ajustes) : null;
    // «bastante distinta»: la relación de Ajustes se aparta más de un 25 % de la de la regla
    const differs = !!rule && ajustes.unitsPerRation > 0 && Math.abs(ajustes.unitsPerRation - rule.unitsPerRation) / rule.unitsPerRation > 0.25;
    return { rule, carbs, rations: byRule?.rations ?? byAjustes?.rations ?? 0, byRule, byAjustes, incomplete: skipped, differs };
  }

  protected calculate(): void {
    this.message.set('');
    const { lines, skipped } = this.buildLines();
    this.incomplete.set(skipped);
    if (!lines.length) {
      this.calc.result.set(null);
      return;
    }
    const carbs = lines.reduce((acumulado, linea) => acumulado + linea.carbs, 0);
    const result: CalcResult = { lines, dose: computeDose(carbs, this.data.settings()) };
    this.calc.result.set(result);
    this.calc.snapshot = this.signature();
  }

  /** Hidratos de un alimento → raciones, redondeadas a un cuarto de ración (mínimo un cuarto si lleva algo de hidratos). */
  private toRations(carbsGrams: number): number {
    const gramosPorRacion = this.data.settings().gramsPerRation || 10;
    if (!(carbsGrams > 0)) return 0;
    return Math.max(0.25, Math.round((carbsGrams / gramosPorRacion) * 4) / 4);
  }

  /** Raciones previstas para la comida elegida como destino (Ajustes), o null. */
  protected targetPlan(): { name: string; harinas: number; verduras: number; fruta: number; total: number } | null {
    const administracionDestino = this.rapidas().find((administracion) => administracion.id === this.targetId);
    if (!administracionDestino || planTotal(administracionDestino.plan) <= 0) return null;
    // el total es el de hidratos (harinas + fruta); las verduras se enseñan pero no cuentan
    return { name: administracionDestino.name, harinas: administracionDestino.plan?.harinas ?? 0, verduras: administracionDestino.plan?.verduras ?? 0, fruta: administracionDestino.plan?.fruta ?? 0, total: planCarbs(administracionDestino.plan) };
  }

  protected async transfer(resultado: CalcResult): Promise<void> {
    if (!this.targetId) return;
    const ok = await this.data.applyCalculation(
      fechaDeHoy(),
      this.targetId,
      resultado.dose.roundedUnits,
      resultado.lines.map((linea) => ({ name: linea.name, quantity: `${formatearNumero(linea.grams)} g`, rations: this.toRations(linea.carbs) })),
    );
    const name = this.rapidas().find((administracion) => administracion.id === this.targetId)?.name ?? 'la comida';
    this.message.set(
      ok
        ? `Añadido al registro de hoy (${name}): ${formatearNumero(resultado.dose.roundedUnits)} U y los alimentos.`
        : 'No se ha podido añadir: esa administración no existe en el registro de hoy.',
    );
  }
}
