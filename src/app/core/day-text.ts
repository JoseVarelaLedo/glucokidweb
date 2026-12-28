import { PRE_ID } from './defaults';
import { Activity, Arrow, DayRecord, ExtraReading, Food, FoodEntry, Meal, Reading } from './models';
import { mealRations } from './predict';
import { CLOSE_GRACE_HOURS, formatearNumero, formatearRaciones, textoAFecha } from './util';

/**
 * Resumen de un día en texto plano, para enviarlo a otra persona. Lista en orden cronológico las administraciones de insulina,
 * las comidas, las mediciones intermedias y la actividad física, cada una con sus datos imprescindibles.
 * Solo depende de los datos del día: no sabe por qué medio se va a compartir (ver `shared/day-export.ts`).
 */

const MINUTOS_POR_DIA = 24 * 60;
const SANGRIA = '  ';

const TENDENCIA_POR_FLECHA: Record<Arrow, string> = {
  up: '↑ subiendo rápido',
  upRight: '↗ subiendo',
  flat: '→ estable',
  downRight: '↘ bajando',
  down: '↓ bajando rápido',
};

/** Un bloque del resumen: la cabecera lleva la hora y el tipo; los detalles van debajo, sangrados. */
interface EventoDelDia {
  /** Minutos desde las 00:00 del día (más de 1440 si ocurrió pasada la medianoche); null si no se anotó la hora. */
  minutoDelDia: number | null;
  textoHora: string;
  titulo: string;
  detalles: string[];
}

function horaAMinutos(hora: string): number | null {
  const partesHora = /^(\d{1,2}):(\d{2})/.exec(hora ?? '');
  return partesHora ? Number(partesHora[1]) * 60 + Number(partesHora[2]) : null;
}

/** Hora del pinchazo (o, si falta, la de comer). Las de madrugada, dentro del margen de cierre, son ya del día siguiente. */
function minutoDeReferencia(comida: Meal): number | null {
  const minuto = horaAMinutos(comida.before.time) ?? horaAMinutos(comida.foodTime);
  return minuto !== null && minuto < CLOSE_GRACE_HOURS * 60 ? minuto + MINUTOS_POR_DIA : minuto;
}

/**
 * Minuto de algo que cuelga de una comida (empezar a comer, terminar, medición posterior). Si por la hora parece muy anterior
 * a la comida es que ocurrió pasada la medianoche: una medición post cena de las 00:30 va detrás de la cena, no al principio.
 */
function minutoRespectoAComida(hora: string, comida: Meal): number | null {
  const minuto = horaAMinutos(hora);
  if (minuto === null) return null;
  const referencia = minutoDeReferencia(comida);
  const esDelDiaSiguiente = referencia === null ? minuto < CLOSE_GRACE_HOURS * 60 : minuto < referencia - MINUTOS_POR_DIA / 2;
  return esDelDiaSiguiente ? minuto + MINUTOS_POR_DIA : minuto;
}

function describirHora(hora: string, minutoDelDia: number | null): string {
  if (minutoDelDia === null) return 'Sin hora';
  return minutoDelDia >= MINUTOS_POR_DIA ? `${hora} (día siguiente)` : hora;
}

/** «Comida · Cena», pero solo «Insulina lenta» si la administración se llama igual que el tipo de anotación. */
function componerTitulo(tipoDeAnotacion: string, nombre: string): string {
  return tipoDeAnotacion.toLowerCase() === nombre.trim().toLowerCase() ? tipoDeAnotacion : `${tipoDeAnotacion} · ${nombre}`;
}

function describirGlucemia(lectura: Reading): string {
  if (lectura.value === null) return '';
  const tendencia = lectura.arrow ? ` ${TENDENCIA_POR_FLECHA[lectura.arrow]}` : '';
  return `${lectura.value} mg/dL${tendencia}`;
}

function describirRaciones(cantidad: number): string {
  return `${formatearRaciones(cantidad)} ${cantidad > 0 && cantidad <= 1 ? 'ración' : 'raciones'}`;
}

function describirAlimento(alimento: FoodEntry): string {
  const cantidad = typeof alimento.rations === 'number' ? describirRaciones(alimento.rations) : alimento.quantity;
  return `- ${alimento.name || 'Alimento sin nombre'}${cantidad ? `: ${cantidad}` : ''}`;
}

/** Las notas pueden tener varias líneas; en el resumen van en una sola para no romper la sangría. */
function enUnaLinea(texto: string | undefined): string {
  return (texto ?? '').replace(/\s+/g, ' ').trim();
}

function eventoDeInsulina(comida: Meal): EventoDelDia | null {
  const { time, value, units } = comida.before;
  if (value === null && units === null) return null;
  const minutoDelDia = minutoDeReferencia(comida);
  const tipoInsulina = comida.kind === 'lenta' ? 'Insulina lenta' : 'Insulina rápida';
  const dosis = units === null ? '' : `${formatearNumero(units)} U`;
  return {
    minutoDelDia,
    textoHora: describirHora(time, horaAMinutos(time) === null ? null : minutoDelDia),
    titulo: componerTitulo(units === null ? 'Glucemia' : tipoInsulina, comida.name),
    detalles: [[dosis, describirGlucemia(comida.before)].filter(Boolean).join(' · ')],
  };
}

function eventoDeComida(comida: Meal, catalogo: Food[]): EventoDelDia | null {
  if (comida.kind === 'lenta') return null;
  const alimentos = comida.items.filter((alimento) => alimento.name || alimento.quantity || typeof alimento.rations === 'number');
  const glucemiaAlTerminar = describirGlucemia(comida.after);
  if (!comida.foodTime && !alimentos.length && !glucemiaAlTerminar) return null;

  const minutoDeComer = minutoRespectoAComida(comida.foodTime, comida);
  const totalRaciones = mealRations(comida, catalogo);
  const detalles = alimentos.map(describirAlimento);
  if (glucemiaAlTerminar) {
    const minutoAlTerminar = minutoRespectoAComida(comida.after.time, comida);
    const horaAlTerminar = minutoAlTerminar === null ? '' : ` (${describirHora(comida.after.time, minutoAlTerminar).replace(' (día siguiente)', ', día siguiente')})`;
    detalles.push(`Al terminar${horaAlTerminar}: ${glucemiaAlTerminar}`);
  }
  return {
    // sin hora de comer, la comida se coloca junto a su pinchazo
    minutoDelDia: minutoDeComer ?? minutoDeReferencia(comida),
    textoHora: describirHora(comida.foodTime, minutoDeComer),
    titulo: `${componerTitulo('Comida', comida.name)}${totalRaciones > 0 ? ` (${describirRaciones(totalRaciones)} de hidratos)` : ''}`,
    detalles,
  };
}

function eventoDeMedicion(medicion: ExtraReading, comidaAnterior: Meal | undefined): EventoDelDia | null {
  const racionesAdicionales = medicion.extraRations ? `+ ${describirRaciones(medicion.extraRations)}` : '';
  const datosMedicion = [describirGlucemia(medicion), racionesAdicionales].filter(Boolean).join(' · ');
  const nota = enUnaLinea(medicion.note);
  if (!datosMedicion && !nota) return null;
  const minutoDelDia = comidaAnterior ? minutoRespectoAComida(medicion.time, comidaAnterior) : horaAMinutos(medicion.time);
  return {
    minutoDelDia,
    textoHora: describirHora(medicion.time, minutoDelDia),
    titulo: `Medición${comidaAnterior ? ` post ${comidaAnterior.name.toLowerCase()}` : ''} · ${medicion.source === 'capilar' ? 'Capilar' : 'Sensor'}`,
    detalles: [datosMedicion, nota && `Nota: ${nota}`].filter(Boolean),
  };
}

function eventoDeActividad(actividad: Activity): EventoDelDia | null {
  const glucemiaAntes = describirGlucemia(actividad.before);
  const glucemiaDespues = describirGlucemia(actividad.after);
  const suplemento = enUnaLinea(actividad.supplementDetail);
  const incidencias = enUnaLinea(actividad.incident);
  const detalles = [
    glucemiaAntes && `Antes: ${glucemiaAntes}`,
    glucemiaDespues && `Al terminar: ${glucemiaDespues}`,
    actividad.supplemented && `Suplemento: ${suplemento || 'sí, sin detalle'}`,
    incidencias && `Incidencias: ${incidencias}`,
  ].filter((detalle): detalle is string => !!detalle);
  if (!actividad.type && !actividad.end && !detalles.length) return null;
  const minutoInicio = horaAMinutos(actividad.start);
  const horaInicio = describirHora(actividad.start, minutoInicio);
  return {
    minutoDelDia: minutoInicio ?? horaAMinutos(actividad.end),
    textoHora: actividad.end ? `${minutoInicio === null ? '?' : horaInicio}–${actividad.end}` : horaInicio,
    titulo: `Actividad · ${actividad.type || 'Sin especificar'}`,
    detalles,
  };
}

function eventosDelDia(dia: DayRecord, catalogo: Food[]): EventoDelDia[] {
  const eventosSinOrdenar = [
    ...dia.meals.flatMap((comida) => [eventoDeInsulina(comida), eventoDeComida(comida, catalogo)]),
    ...dia.extras.map((medicion) =>
      eventoDeMedicion(medicion, medicion.afterInjectionId === PRE_ID ? undefined : dia.meals.find((comida) => comida.injectionId === medicion.afterInjectionId)),
    ),
    ...dia.activities.map(eventoDeActividad),
  ].filter((evento): evento is EventoDelDia => evento !== null);
  // lo que no tiene hora va al final; a igual hora se respeta el orden anterior (la insulina antes que su comida)
  const posicion = (evento: EventoDelDia): number => evento.minutoDelDia ?? Number.MAX_SAFE_INTEGER;
  return eventosSinOrdenar.sort((primero, segundo) => posicion(primero) - posicion(segundo));
}

/** «Lunes, 28 de diciembre de 2026» */
export function fechaLargaDelDia(fechaTexto: string): string {
  const fechaLarga = textoAFecha(fechaTexto).toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  return fechaLarga.charAt(0).toUpperCase() + fechaLarga.slice(1);
}

/** Resumen del día en texto plano, o cadena vacía si no hay nada anotado. */
export function resumirDiaEnTexto(dia: DayRecord, catalogo: Food[]): string {
  const eventos = eventosDelDia(dia, catalogo);
  if (!eventos.length) return '';
  const bloques = eventos.map((evento) => [`${evento.textoHora} · ${evento.titulo}`, ...evento.detalles.map((detalle) => SANGRIA + detalle)].join('\n'));
  return [`Resumen del día\n${fechaLargaDelDia(dia.date)}`, ...bloques].join('\n\n') + '\n';
}
