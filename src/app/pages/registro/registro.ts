import { NgTemplateOutlet } from '@angular/common';
import { Component, DoCheck, HostListener, OnDestroy, OnInit, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { AlertsService } from '../../core/alerts.service';
import { AutoSave } from '../../core/autosave';
import { DataService } from '../../core/data.service';
import { dayMark } from '../../core/glucose';
import { LayoutService } from '../../core/layout.service';
import { Activity, DayMark, DayRecord, ExtraReading, FoodEntry, Meal, RationPlan } from '../../core/models';
import { addDays, jsonCanonico, formatearNumero, formatearRaciones, isClosedDay, nowTime, round, textoAFecha, fechaDeHoy, uid } from '../../core/util';
import { AuthService } from '../../core/auth.service';
import { PRE_ID, emptyReading, planTotal } from '../../core/defaults';
import { findFood, mealRations, planCarbs } from '../../core/predict';
import { Calendar } from '../../shared/calendar';
import { FoodPicker } from '../../shared/food-picker';
import { DayCurve } from '../../shared/day-curve';
import { DayExport } from '../../shared/day-export';
import { DaySnapshot } from '../../shared/day-snapshot';
import { Evolution } from '../../shared/evolution';
import { MonitorPanel } from '../../shared/monitor-panel';
import { SensorImport } from '../../shared/sensor-import';
import { sensorDayOf } from '../../core/calibration';
import { Period } from '../../core/evolution';
import { ReportPanel } from '../../shared/report';
import { ReadingEditor } from '../../shared/reading-editor';
import { WaitHint } from '../../shared/wait-hint';

const ACTIVITY_SUGGESTIONS = [
  'Fútbol',
  'Baloncesto',
  'Natación',
  'Bicicleta',
  'Paseo',
  'Carrera',
  'Educación física',
  'Baile',
  'Parque / juego libre',
];

@Component({
  selector: 'app-registro',
  imports: [FormsModule, NgTemplateOutlet, RouterLink, Calendar, ReadingEditor, DayCurve, DayExport, FoodPicker, DaySnapshot, Evolution, MonitorPanel, SensorImport, ReportPanel, WaitHint],
  templateUrl: './registro.html',
})
export class Registro implements OnInit, DoCheck, OnDestroy {
  protected readonly data = inject(DataService);
  protected readonly layout = inject(LayoutService);
  private readonly alerts = inject(AlertsService);
  private readonly auth = inject(AuthService);
  private readonly route = inject(ActivatedRoute);

  protected readonly date = signal(fechaDeHoy());
  protected day: DayRecord | null = null;
  protected readonly loading = signal(true);
  protected readonly loadError = signal('');
  protected readonly calendarOpen = signal(false);
  protected readonly curveOpen = signal(false);
  /** Vista: el día o la evolución por semanas, meses o año. */
  protected readonly view = signal<'dia' | Period | 'monitor' | 'informe'>('dia');
  protected readonly views: ReadonlyArray<{ key: 'dia' | Period | 'monitor' | 'informe'; label: string }> = [
    { key: 'dia', label: 'Día' },
    { key: 'semana', label: 'Semana' },
    { key: 'mes', label: 'Mes' },
    { key: 'anio', label: 'Año' },
    { key: 'monitor', label: 'Sensor' },
    { key: 'informe', label: 'Informe' },
  ];
  protected period(): Period {
    const vistaActual = this.view();
    return vistaActual === 'semana' || vistaActual === 'mes' || vistaActual === 'anio' ? vistaActual : 'semana';
  }

  /** Día de vida del sensor en la fecha mostrada (si se anotó el cambio de sensor). */
  protected sensorDay(): number | null {
    return sensorDayOf(this.date(), this.data.settings().sensors);
  }
  /** Fecha de un día cerrado que un administrador ha reabierto para corregirlo (solo mientras se está en él). */
  private readonly reopened = signal('');
  protected readonly marks = signal<Record<string, DayMark>>({});
  protected readonly openIds = signal<ReadonlySet<string>>(new Set());
  protected readonly activitySuggestions = ACTIVITY_SUGGESTIONS;
  protected readonly formatoNumero = formatearNumero;
  protected readonly today = fechaDeHoy;

  private readonly loadedMonths = new Set<string>();
  private seq = 0;
  private readonly unitCache = new Map<string, number[]>();
  private readonly auto = new AutoSave<DayRecord>(
    () => this.day,
    async (dia) => {
      await this.data.saveDay(dia);
      this.setMark(dia);
      // avisa a los demás cuidadores si hay una lectura de hipo/hiperglucemia nueva
      void this.alerts.check(dia);
    },
  );
  private unwatch?: () => void;
  /** Comidas cuya glucemia ya estaba anotada (o ya se procesó): solo se propone la dosis la primera vez que se anota. */
  private readonly valueSeen = new Set<string>();

  ngOnInit(): void {
    // al llegar desde otra pantalla (p. ej. el calendario de un alimento) se puede abrir un día concreto: /registro?fecha=AAAA-MM-DD
    const fechaPedida = this.route.snapshot.queryParamMap.get('fecha');
    void this.goTo(fechaPedida && /^\d{4}-\d{2}-\d{2}$/.test(fechaPedida) ? fechaPedida : fechaDeHoy());
  }

  ngDoCheck(): void {
    this.applyDefaultUnits();
    this.auto.check();
  }

  ngOnDestroy(): void {
    this.unwatch?.();
    void this.auto.flush();
  }

  /** En el móvil, al pasar a segundo plano o cerrar la pestaña, guardamos lo pendiente. */
  @HostListener('document:visibilitychange')
  @HostListener('window:pagehide')
  protected onHide(): void {
    void this.auto.flush();
  }

  /* ------------------------- navegación entre días ------------------------- */

  protected async goTo(date: string): Promise<void> {
    const secuenciaLocal = ++this.seq;
    await this.auto.flush();
    this.date.set(date);
    if (this.reopened() !== date) this.reopened.set('');
    this.loading.set(true);
    this.loadError.set('');
    try {
      const dia = await this.data.getDay(date);
      if (secuenciaLocal !== this.seq) return;
      this.day = dia;
      this.auto.reset(dia);
      this.alerts.baseline(dia);
      this.markSeen(dia);
      const firstPending = dia.meals.find((comida) => !this.isIdleOptional(comida) && (comida.before.value === null || comida.before.units === null));
      this.openIds.set(new Set(firstPending ? [firstPending.injectionId] : []));
      this.ensureMonth(date.slice(0, 7));
      this.watchRemote(date);
    } catch (error) {
      if (secuenciaLocal !== this.seq) return;
      this.day = null;
      this.loadError.set('No se ha podido cargar este día. ' + (error instanceof Error ? error.message : ''));
    } finally {
      if (secuenciaLocal === this.seq) this.loading.set(false);
    }
  }

  /**
   * Cambios que hacen otros cuidadores sobre este mismo día: se reflejan al instante.
   * Si tienes cambios sin guardar, no se pisan (se guardan en menos de un segundo).
   */
  private watchRemote(date: string): void {
    this.unwatch?.();
    this.unwatch = this.data.watchDay(date, (remote) => {
      if (this.date() !== date || !this.day || this.auto.dirty) return;
      if (jsonCanonico(remote) === jsonCanonico(this.day)) return;
      this.day = remote;
      this.auto.reset(remote);
      this.alerts.baseline(remote);
      this.markSeen(remote);
    });
  }

  protected shift(cantidadDias: number): void {
    void this.goTo(addDays(this.date(), cantidadDias));
  }

  protected onPick(date: string): void {
    this.calendarOpen.set(false);
    void this.goTo(date);
  }

  /** Los días pasados se cierran: solo lectura (salvo que un administrador los reabra). */
  protected locked(): boolean {
    return isClosedDay(this.date()) && this.reopened() !== this.date();
  }

  /** Corregir un día cerrado está reservado a administradores (y al modo local, de un solo usuario). */
  protected canReopen(): boolean {
    return this.auth.isAdmin() || this.auth.status() === 'local';
  }

  protected reopen(): void {
    if (this.canReopen()) this.reopened.set(this.date());
  }

  protected relock(): void {
    void this.auto.flush();
    this.reopened.set('');
  }

  protected isClosedDay_(): boolean {
    return isClosedDay(this.date());
  }

  protected isToday(): boolean {
    return this.date() === fechaDeHoy();
  }

  protected dateLabel(): string {
    const textoFecha = textoAFecha(this.date()).toLocaleDateString('es-ES', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    });
    return textoFecha.charAt(0).toUpperCase() + textoFecha.slice(1);
  }

  protected ensureMonth(anioMes: string): void {
    if (this.loadedMonths.has(anioMes)) return;
    this.loadedMonths.add(anioMes);
    this.data
      .getMonth(anioMes)
      .then((days) => {
        const add: Record<string, DayMark> = {};
        for (const dia of days) add[dia.date] = dayMark(dia);
        this.marks.update((marcasActuales) => ({ ...add, ...marcasActuales }));
      })
      .catch(() => this.loadedMonths.delete(anioMes));
  }

  private setMark(dia: DayRecord): void {
    this.marks.update((marcasActuales) => ({ ...marcasActuales, [dia.date]: dayMark(dia) }));
  }

  /* ------------------------- administraciones ------------------------- */

  protected isOpen(comida: Meal): boolean {
    return this.openIds().has(comida.injectionId);
  }

  protected toggleOpen(comida: Meal): void {
    this.openIds.update((idsActuales) => {
      const idsNuevos = new Set(idsActuales);
      if (idsNuevos.has(comida.injectionId)) idsNuevos.delete(comida.injectionId);
      else idsNuevos.add(comida.injectionId);
      return idsNuevos;
    });
  }

  /** Comida opcional (p. ej. media mañana) que no se ha usado: no cuenta como pendiente. */
  protected isIdleOptional(comida: Meal): boolean {
    return (
      !!comida.optional &&
      !comida.before.time &&
      comida.before.value === null &&
      !comida.before.arrow &&
      comida.before.units === null &&
      !comida.foodTime &&
      comida.items.length === 0 &&
      comida.after.value === null
    );
  }

  /** Lo obligatorio de una administración: hora, glucemia y unidades. La flecha es opcional (puede anotarse a posteriori o ser un capilar). */
  protected missing(comida: Meal): string[] {
    const out: string[] = [];
    if (this.isIdleOptional(comida)) return out;
    if (!comida.before.time) out.push('hora');
    if (comida.before.value === null) out.push('glucemia');
    if (comida.before.units === null) out.push('unidades');
    return out;
  }

  private markSeen(dia: DayRecord): void {
    this.valueSeen.clear();
    for (const comida of dia.meals) if (comida.before.value !== null) this.valueSeen.add(dia.date + '|' + comida.injectionId);
  }

  /**
   * Al anotar por primera vez la glucemia de una administración, se propone la dosis por defecto
   * configurada en Ajustes (si hay). Se puede cambiar o quitar con el desplegable.
   */
  private applyDefaultUnits(): void {
    const dia = this.day;
    if (!dia) return;
    for (const comida of dia.meals) {
      if (comida.before.value === null) continue;
      const key = dia.date + '|' + comida.injectionId;
      if (this.valueSeen.has(key)) continue;
      this.valueSeen.add(key);
      if (comida.before.units !== null) continue;
      const unidadesPorDefecto = this.data.settings().injections.find((pauta) => pauta.id === comida.injectionId)?.defaultUnits;
      if (unidadesPorDefecto != null && unidadesPorDefecto > 0) comida.before.units = unidadesPorDefecto;
    }
  }

  protected defaultUnits(comida: Meal): number | null {
    return this.data.settings().injections.find((pauta) => pauta.id === comida.injectionId)?.defaultUnits ?? null;
  }

  /** Opciones del desplegable de unidades (enteras y medias), según la configuración. */
  protected unitOptions(comida: Meal): number[] {
    const inyeccion = this.data.settings().injections.find((pauta) => pauta.id === comida.injectionId);
    const max = inyeccion?.maxUnits ?? 20;
    const step = this.data.settings().doseStep || 0.5;
    const unidadesActuales = comida.before.units;
    const key = `${max}|${step}|${unidadesActuales}`;
    let opciones = this.unitCache.get(key);
    if (!opciones) {
      opciones = [];
      for (let indice = 0; indice <= Math.round(max / step); indice++) opciones.push(round(indice * step, 2));
      if (unidadesActuales !== null && !opciones.includes(unidadesActuales)) opciones = [...opciones, unidadesActuales].sort((primero, segundo) => primero - segundo);
      this.unitCache.set(key, opciones);
    }
    return opciones;
  }

  /* ------------------------- comida ------------------------- */

  protected setNow(comida: Meal): void {
    comida.foodTime = nowTime();
  }

  /** Sin espera entre el pinchazo y la comida: se empieza a comer a la hora de la insulina. La glucemia de partida ya es la de esa administración. */
  protected copyInjectionTime(comida: Meal): void {
    comida.foodTime = comida.before.time;
  }

  /** Administraciones de rápida del día con hora y glucemia anotadas: de ellas puede copiar los datos la insulina lenta. */
  protected copySources(dia: DayRecord): Meal[] {
    return dia.meals.filter((comida) => comida.kind === 'rapida' && !!comida.before.time && comida.before.value !== null);
  }

  /** Copia la lectura (hora, glucemia y flecha) de una administración a otra. Las unidades son de cada insulina y no se copian. */
  protected copyReading(origen: Meal, destino: Meal): void {
    const { time, value, arrow } = origen.before;
    Object.assign(destino.before, { time, value, arrow });
  }

  protected addItem(comida: Meal): void {
    comida.items.push({ id: uid(), name: '', quantity: '', rations: null });
  }

  /** Texto corto de una cantidad de raciones (cabe en el móvil): «0 rac.», «¼ rac.», «1 rac.», «1½ rac.»… */
  protected rationLabel(cantidad: number): string {
    return `${formatearRaciones(cantidad)} rac.`;
  }

  private readonly rationBase = Array.from({ length: 49 }, (_, indice) => indice * 0.25); // 0 … 12 raciones

  /** Opciones del selector de raciones (de cuarto en cuarto). Si el alimento trae otro valor, también se ofrece. */
  protected rationOptions(it: FoodEntry): number[] {
    const racionesActuales = it.rations;
    if (typeof racionesActuales === 'number' && !this.rationBase.includes(racionesActuales)) return [...this.rationBase, racionesActuales].sort((primero, segundo) => primero - segundo);
    return this.rationBase;
  }

  /** Raciones previstas para esta comida (Ajustes), o null si no se ha configurado nada. */
  protected plan(comida: Meal): (RationPlan & { total: number }) | null {
    const planRaciones = this.data.settings().injections.find((pauta) => pauta.id === comida.injectionId)?.plan;
    // se enseña si hay algo previsto, pero el total es el de HIDRATOS (harinas + fruta): las verduras no cuentan
    return planRaciones && planTotal(planRaciones) > 0 ? { ...planRaciones, total: planCarbs(planRaciones) } : null;
  }

  /** Gramos de un alimento del catálogo que equivalen a una ración (null si no tiene hidratos). */
  protected foodRationGrams(alimento: { carbsPer100g: number }): number | null {
    return alimento.carbsPer100g > 0 ? (this.gramsPerRation() * 100) / alimento.carbsPer100g : null;
  }

  /** Equivalencia en gramos del alimento escrito (si está en el catálogo): «1 ración de Pasta cocida = 40 g · 2 rac. ≈ 80 g». */
  protected foodHint(it: FoodEntry): string | null {
    const alimento = findFood(it.name ?? '', this.data.foods());
    if (!alimento) return null;
    const gramos = this.foodRationGrams(alimento);
    if (gramos === null) return `${alimento.name}: sin hidratos, no suma raciones.`;
    let texto = `1 ración de ${alimento.name} = ${formatearNumero(gramos, 0)} g`;
    if (typeof it.rations === 'number' && it.rations > 0 && it.rations !== 1) texto += ` · ${this.rationLabel(it.rations)} ≈ ${formatearNumero(it.rations * gramos, 0)} g`;
    return texto;
  }

  /** Raciones de hidratos de la comida (los alimentos sin hidratos del catálogo, como el brócoli, no suman). */
  protected rationsTotal(comida: Meal): number {
    return mealRations(comida, this.data.foods());
  }

  protected gramsPerRation(): number {
    return this.data.settings().gramsPerRation || 10;
  }

  protected removeItem(comida: Meal, it: FoodEntry): void {
    comida.items = comida.items.filter((otraEntrada) => otraEntrada.id !== it.id);
  }

  /* ------------------------- mediciones intermedias ------------------------- */

  /** Las mediciones intermedias se cuelgan de las comidas de rápida (la lenta no tiene). */
  protected canHaveExtras(comida: Meal): boolean {
    return comida.kind !== 'lenta';
  }

  protected extrasFor(dia: DayRecord, comida: Meal): ExtraReading[] {
    // sin ordenar aquí: si la lista se reordenara mientras se teclea la hora, la tarjeta cambiaría de sitio y se perdería el foco (ver sortExtras)
    return dia.extras.filter((medicion) => medicion.afterInjectionId === comida.injectionId);
  }

  /** Mediciones de madrugada o previas al desayuno (no cuelgan de ninguna comida). */
  protected preExtras(dia: DayRecord): ExtraReading[] {
    return dia.extras.filter((medicion) => medicion.afterInjectionId === PRE_ID);
  }

  /**
   * Ordena las mediciones por hora, pero solo cuando se sale de la tarjeta (no al teclear): reordenar mientras se escribe
   * movía la tarjeta en el DOM, el campo perdía el foco y la hora tecleada se quedaba a medias.
   */
  protected sortExtras(dia: DayRecord, evento: FocusEvent): void {
    const card = evento.currentTarget as HTMLElement | null;
    const to = evento.relatedTarget as Node | null;
    if (card && to && card.contains(to)) return; // sigue dentro de la misma tarjeta
    const sorted = [...dia.extras].sort((primero, segundo) => (primero.time || '99:99').localeCompare(segundo.time || '99:99'));
    if (sorted.some((medicion, indice) => medicion !== dia.extras[indice])) dia.extras = sorted;
  }

  protected addPre(dia: DayRecord): void {
    this.pushExtra(dia, PRE_ID);
  }

  protected addExtra(dia: DayRecord, comida: Meal): void {
    this.pushExtra(dia, comida.injectionId);
  }

  private pushExtra(dia: DayRecord, afterInjectionId: string): void {
    dia.extras.push({
      id: uid(),
      afterInjectionId,
      source: 'capilar',
      time: this.isToday() ? nowTime() : '',
      value: null,
      arrow: null,
      note: '',
      extraRations: null,
    });
  }

  /** Tras importar el CSV del sensor: recarga el día que se está viendo para que aparezca la serie. */
  protected onImported(): void {
    void this.goTo(this.date());
  }

  protected removeExtra(dia: DayRecord, medicion: ExtraReading): void {
    if (confirm('¿Eliminar esta medición?')) dia.extras = dia.extras.filter((otraMedicion) => otraMedicion.id !== medicion.id);
  }

  /* ------------------------- actividad física ------------------------- */

  protected addActivity(dia: DayRecord): void {
    const actividad: Activity = {
      id: uid(),
      start: this.isToday() ? nowTime() : '',
      end: '',
      type: '',
      before: emptyReading(),
      after: emptyReading(),
      supplemented: false,
      supplementDetail: '',
      incident: '',
    };
    dia.activities.push(actividad);
  }

  protected removeActivity(dia: DayRecord, actividad: Activity): void {
    if (confirm('¿Eliminar esta actividad?')) dia.activities = dia.activities.filter((otraActividad) => otraActividad.id !== actividad.id);
  }

  protected setActivityNow(actividad: Activity, field: 'start' | 'end'): void {
    actividad[field] = nowTime();
  }
}
