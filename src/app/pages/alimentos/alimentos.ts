import { Component, DoCheck, OnDestroy, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AutoSave } from '../../core/autosave';
import { DataService } from '../../core/data.service';
import { FOOD_GROUPS } from '../../core/defaults';
import { Food } from '../../core/models';
import { FoodCalendar } from '../../shared/food-calendar';
import { ImportPreview, MAX_FILE_BYTES, applyImport, foodsToJson, parseFoodsJson } from '../../core/foods-io';
import { formatearNumero, round, fechaDeHoy, uid } from '../../core/util';

@Component({
  selector: 'app-alimentos',
  imports: [FormsModule, FoodCalendar],
  templateUrl: './alimentos.html',
})
export class Alimentos implements DoCheck, OnDestroy {
  protected readonly data = inject(DataService);
  protected readonly formatoNumero = formatearNumero;
  protected readonly groupNames: readonly string[] = FOOD_GROUPS;

  protected readonly query = signal('');
  protected readonly selectedId = signal('');
  /** Cantidad de referencia del control gradual (10–100 g). */
  protected readonly refGrams = signal(100);

  /* ---------------- importar / exportar JSON ---------------- */
  protected readonly preview = signal<ImportPreview | null>(null);
  protected readonly importName = signal('');
  protected readonly importMode = signal<'mezclar' | 'reemplazar'>('mezclar');
  protected readonly ioMsg = signal('');

  protected exportFoods(): void {
    const json = foodsToJson(this.data.foods(), this.gramsPerRation());
    const urlDescarga = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    const enlace = document.createElement('a');
    enlace.href = urlDescarga;
    enlace.download = `glucokid-alimentos-${fechaDeHoy()}.json`;
    document.body.appendChild(enlace);
    enlace.click();
    enlace.remove();
    setTimeout(() => URL.revokeObjectURL(urlDescarga), 1000);
    this.ioMsg.set(`Exportados ${this.data.foods().length} alimentos.`);
  }

  protected async onFile(evento: Event): Promise<void> {
    const input = evento.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = ''; // permite volver a elegir el mismo archivo
    this.ioMsg.set('');
    if (!file) return;
    this.importName.set(file.name);
    if (file.size > MAX_FILE_BYTES) {
      this.preview.set({ items: [], errors: ['El archivo es demasiado grande (máximo 1 MB).'], warnings: [], counts: { nuevo: 0, actualiza: 0, igual: 0 } });
      return;
    }
    this.preview.set(parseFoodsJson(await file.text(), this.data.foods(), this.gramsPerRation()));
  }

  protected applyImport(): void {
    const vistaPrevia = this.preview();
    if (!vistaPrevia || !vistaPrevia.items.length) return;
    const mode = this.importMode();
    if (mode === 'reemplazar' && !confirm(`Se sustituirá todo el catálogo (${this.data.foods().length} alimentos) por los ${vistaPrevia.items.length} del archivo. ¿Continuar?`)) return;
    this.data.foods.set(applyImport(this.data.foods(), vistaPrevia, mode));
    this.ioMsg.set(
      mode === 'reemplazar'
        ? `Catálogo sustituido: ${vistaPrevia.items.length} alimentos.`
        : `Importado: ${vistaPrevia.counts.nuevo} nuevos y ${vistaPrevia.counts.actualiza} actualizados.`,
    );
    this.selectedId.set('');
    this.preview.set(null);
  }

  protected cancelImport(): void {
    this.preview.set(null);
  }

  protected readonly alimentoSeleccionado = computed<Food | undefined>(() => this.data.foods().find((alimento) => alimento.id === this.selectedId()));

  private readonly auto = new AutoSave<Food[]>(
    () => this.data.foods(),
    (alimentos) => this.data.saveFoods(alimentos),
  );

  constructor() {
    this.auto.reset(this.data.foods());
  }

  ngDoCheck(): void {
    this.auto.check();
  }

  ngOnDestroy(): void {
    void this.auto.flush();
  }

  /** Lista filtrada y agrupada. Es un método (no computed) porque los nombres/grupos se editan "in situ". */
  protected groups(): Array<{ name: string; foods: Food[] }> {
    const consulta = this.query().trim().toLowerCase();
    const by = new Map<string, Food[]>();
    for (const alimento of this.data.foods()) {
      if (consulta && !alimento.name.toLowerCase().includes(consulta)) continue;
      const list = by.get(alimento.group) ?? [];
      list.push(alimento);
      by.set(alimento.group, list);
    }
    const order = (grupo: string) => {
      const indice = this.groupNames.indexOf(grupo);
      return indice < 0 ? 99 : indice;
    };
    return [...by.entries()]
      .sort((primero, segundo) => order(primero[0]) - order(segundo[0]))
      .map(([name, foods]) => ({ name, foods: [...foods].sort((primero, segundo) => primero.name.localeCompare(segundo.name, 'es')) }));
  }

  protected select(alimento: Food): void {
    this.selectedId.set(alimento.id);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  protected add(): void {
    const alimentoNuevo: Food = { id: uid(), name: 'Nuevo alimento', group: 'Otros', carbsPer100g: 0 };
    this.data.foods.update((list) => [...list, alimentoNuevo]);
    this.query.set('');
    this.select(alimentoNuevo);
  }

  protected remove(alimento: Food): void {
    if (!confirm(`¿Eliminar «${alimento.name}» del catálogo?`)) return;
    this.data.foods.update((list) => list.filter((otroAlimento) => otroAlimento.id !== alimento.id));
    this.selectedId.set('');
  }

  /** Hidratos que aporta la cantidad de referencia elegida con el control gradual. */
  protected carbsAtRef(alimento: Food): number {
    return round((alimento.carbsPer100g * this.refGrams()) / 100, 2);
  }

  protected setCarbsAtRef(alimento: Food, value: number | null): void {
    const hidratosEnReferencia = value === null || Number.isNaN(value) || value < 0 ? 0 : value;
    alimento.carbsPer100g = round((hidratosEnReferencia * 100) / this.refGrams(), 4);
  }

  /** Gramos de hidratos de una ración (Ajustes; 10 g por defecto). */
  protected gramsPerRation(): number {
    return this.data.settings().gramsPerRation || 10;
  }

  /** Gramos de ESTE alimento que equivalen a una ración (null si no tiene hidratos). */
  protected rationGrams(alimento: Food): number | null {
    return alimento.carbsPer100g > 0 ? round((this.gramsPerRation() * 100) / alimento.carbsPer100g, 1) : null;
  }

  /** Al editar «gramos por ración» se recalculan los hidratos por 100 g (que es lo que guarda el catálogo). */
  protected setRationGrams(alimento: Food, value: number | null): void {
    if (value === null || Number.isNaN(value) || value <= 0) return;
    alimento.carbsPer100g = round((this.gramsPerRation() * 100) / value, 4);
  }

  protected rationsAtRef(alimento: Food): number {
    const gramosPorRacion = this.data.settings().gramsPerRation || 10;
    return (alimento.carbsPer100g * this.refGrams()) / 100 / gramosPorRacion;
  }
}
