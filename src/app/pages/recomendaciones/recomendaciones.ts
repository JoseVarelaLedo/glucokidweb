import { NgTemplateOutlet } from '@angular/common';
import { Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { CalibrationService } from '../../core/calibration.service';
import { WINDOW_DAYS } from '../../core/calibration';
import { DataService } from '../../core/data.service';
import { DateRange, periodLabel, rangeOf, shiftAnchor } from '../../core/evolution';
import { DayRecord } from '../../core/models';
import { Level, residualHook } from '../../core/predict';
import { ORDEN_CATEGORIAS, PeriodoRecomendacion, Recomendacion, ResumenRecomendaciones, TITULO_CATEGORIA, construirRecomendaciones, rangoDeAprendizaje } from '../../core/recommendations';
import { ResidualAiService } from '../../core/residual-ai.service';
import { addDays, fechaDeHoy, textoAFecha } from '../../core/util';

/** Hora a partir de la cual se abre el día de hoy en lugar del de ayer. */
const HORA_DE_CIERRE_DEL_DIA = 20;
const ICONO_NIVEL: Record<Level, string> = { alerta: '⚠', atencion: '!', info: 'i', ok: '✓' };
const NOMBRE_PERIODO: Record<PeriodoRecomendacion, string> = { dia: 'día', semana: 'semana', mes: 'mes', anio: 'año' };
const ESTE_PERIODO: Record<PeriodoRecomendacion, string> = { dia: 'este día', semana: 'esta semana', mes: 'este mes', anio: 'este año' };

const esPeriodo = (texto: string | null): texto is PeriodoRecomendacion => texto === 'dia' || texto === 'semana' || texto === 'mes' || texto === 'anio';
const rangoDelPeriodo = (periodo: PeriodoRecomendacion, fecha: string): DateRange => (periodo === 'dia' ? { from: fecha, to: fecha } : rangeOf(periodo, fecha));
const desplazarFecha = (periodo: PeriodoRecomendacion, fecha: string, cantidad: number): string => (periodo === 'dia' ? addDays(fecha, cantidad) : shiftAnchor(periodo, fecha, cantidad));

/** El último periodo ya terminado, o el actual si está en su último día y a partir de HORA_DE_CIERRE_DEL_DIA. El año es siempre el actual: esperar a enero para ver algo no ayuda. */
function fechaInicialDelPeriodo(periodo: PeriodoRecomendacion): string {
  const hoy = fechaDeHoy();
  const estaTerminando = rangoDelPeriodo(periodo, hoy).to === hoy && new Date().getHours() >= HORA_DE_CIERRE_DEL_DIA;
  return estaTerminando || periodo === 'anio' ? hoy : desplazarFecha(periodo, hoy, -1);
}

interface GrupoDeRecomendaciones {
  titulo: string;
  recomendaciones: Recomendacion[];
}

function agruparPorCategoria(recomendaciones: Recomendacion[]): GrupoDeRecomendaciones[] {
  return ORDEN_CATEGORIAS.map((categoria) => ({ titulo: TITULO_CATEGORIA[categoria], recomendaciones: recomendaciones.filter((recomendacion) => recomendacion.categoria === categoria) })).filter(
    (grupo) => grupo.recomendaciones.length > 0,
  );
}

/**
 * Recomendaciones al terminar el día, la semana, el mes o el año (ver `core/recommendations.ts`).
 * Es informativa y sin base médica: el aviso está siempre visible y ninguna recomendación habla de dosis.
 */
@Component({
  selector: 'app-recomendaciones',
  imports: [NgTemplateOutlet, RouterLink],
  templateUrl: './recomendaciones.html',
})
export class Recomendaciones {
  private readonly datos = inject(DataService);
  private readonly calibracion = inject(CalibrationService);
  protected readonly correccionTensorFlow = inject(ResidualAiService);

  protected readonly periodosDisponibles: ReadonlyArray<{ clave: PeriodoRecomendacion; nombre: string }> = [
    { clave: 'dia', nombre: 'Día' },
    { clave: 'semana', nombre: 'Semana' },
    { clave: 'mes', nombre: 'Mes' },
    { clave: 'anio', nombre: 'Año' },
  ];
  protected readonly periodo = signal<PeriodoRecomendacion>('dia');
  protected readonly fechaDeReferencia = signal(fechaInicialDelPeriodo('dia'));
  protected readonly cargando = signal(true);
  protected readonly errorDeCarga = signal('');
  private readonly registrosCargados = signal<{ registros: DayRecord[]; periodo: PeriodoRecomendacion; rango: DateRange } | null>(null);
  private identificadorDeCarga = 0;

  protected readonly rango = computed(() => rangoDelPeriodo(this.periodo(), this.fechaDeReferencia()));
  protected readonly etiquetaDelPeriodo = computed(() => {
    const periodo = this.periodo();
    if (periodo !== 'dia') return periodLabel(periodo, this.fechaDeReferencia());
    const textoFecha = textoAFecha(this.fechaDeReferencia()).toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    return textoFecha.charAt(0).toUpperCase() + textoFecha.slice(1);
  });
  protected readonly nombrePeriodo = computed(() => NOMBRE_PERIODO[this.periodo()]);
  protected readonly estePeriodo = computed(() => ESTE_PERIODO[this.periodo()]);
  protected readonly esPeriodoActual = computed(() => this.rango().to >= fechaDeHoy());

  protected readonly resumen = computed<ResumenRecomendaciones | null>(() => {
    const cargados = this.registrosCargados();
    if (!cargados) return null;
    this.correccionTensorFlow.version(); // se recalcula cuando termina de entrenarse la corrección
    return construirRecomendaciones({
      ...cargados,
      ajustes: this.datos.settings(),
      alimentos: this.datos.foods(),
      ajusteModelo: this.calibracion.fit(),
      correccionTensorFlow: residualHook(),
    });
  });
  protected readonly gruposDelPeriodo = computed(() => agruparPorCategoria(this.resumen()?.delPeriodo ?? []));
  protected readonly gruposAprendidos = computed(() => agruparPorCategoria(this.resumen()?.otrasAprendidas ?? []));
  protected readonly hayRecomendacionesDeAlimentos = computed(() => {
    const resumen = this.resumen();
    return !!resumen && [...resumen.delPeriodo, ...resumen.otrasAprendidas].some((recomendacion) => recomendacion.categoria === 'alimentos' || recomendacion.categoria === 'combinaciones');
  });
  protected readonly ajusteDelModelo = this.calibracion.fit;

  constructor() {
    // desde Registro se llega con el periodo y la fecha que se estaban viendo: /recomendaciones?periodo=semana&fecha=AAAA-MM-DD
    const parametros = inject(ActivatedRoute).snapshot.queryParamMap;
    const periodoPedido = parametros.get('periodo');
    const fechaPedida = parametros.get('fecha');
    if (esPeriodo(periodoPedido)) {
      this.periodo.set(periodoPedido);
      this.fechaDeReferencia.set(fechaPedida && /^\d{4}-\d{2}-\d{2}$/.test(fechaPedida) ? fechaPedida : fechaInicialDelPeriodo(periodoPedido));
    }
    effect(() => {
      const periodo = this.periodo();
      const rango = this.rango();
      untracked(() => void this.cargar(periodo, rango));
    });
  }

  protected iconoDe(nivel: Level): string {
    return ICONO_NIVEL[nivel];
  }

  protected elegirPeriodo(periodo: PeriodoRecomendacion): void {
    if (periodo === this.periodo()) return;
    this.periodo.set(periodo);
    this.fechaDeReferencia.set(fechaInicialDelPeriodo(periodo));
  }

  protected desplazarPeriodo(cantidad: number): void {
    this.fechaDeReferencia.set(desplazarFecha(this.periodo(), this.fechaDeReferencia(), cantidad));
  }

  protected reintentar(): void {
    void this.cargar(this.periodo(), this.rango());
  }

  private async cargar(periodo: PeriodoRecomendacion, rango: DateRange): Promise<void> {
    const cargaActual = ++this.identificadorDeCarga;
    this.cargando.set(true);
    this.errorDeCarga.set('');
    try {
      await this.calibracion.ensure(); // el historial ajusta el modelo predictivo y, si está activada, entrena la corrección de TensorFlow
      const registros = await this.leerRegistros(rangoDeAprendizaje(rango, fechaDeHoy()));
      if (cargaActual !== this.identificadorDeCarga) return;
      this.registrosCargados.set({ registros, periodo, rango });
    } catch (error) {
      if (cargaActual !== this.identificadorDeCarga) return;
      this.registrosCargados.set(null);
      this.errorDeCarga.set('No se han podido cargar los registros. ' + (error instanceof Error ? error.message : ''));
    } finally {
      if (cargaActual === this.identificadorDeCarga) this.cargando.set(false);
    }
  }

  /**
   * Para no gastar lecturas de Firestore se reutiliza el historial que ya está en memoria, y solo se vuelven a leer los últimos días,
   * que son los que pueden haber cambiado desde que se cargó.
   */
  private async leerRegistros(rango: DateRange): Promise<DayRecord[]> {
    const hoy = fechaDeHoy();
    const historialDisponible = !this.calibracion.error() && rango.from >= addDays(hoy, -(WINDOW_DAYS - 1));
    if (!historialDisponible) return this.datos.getRange(rango.from, rango.to);
    const primerDiaReciente = addDays(hoy, -2);
    const recientes = rango.to >= primerDiaReciente ? await this.datos.getRange(primerDiaReciente, rango.to) : [];
    return [...this.calibracion.history().filter((dia) => dia.date >= rango.from && dia.date <= rango.to && dia.date < primerDiaReciente), ...recientes];
  }
}
