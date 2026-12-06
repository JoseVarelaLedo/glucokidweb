import { DayRecord, Food, InjectionDef, Meal, PredictModel, RationPlan, Reading, Settings } from './models';

export function emptyReading(): Reading {
  return { time: '', value: null, arrow: null };
}

export const SETTINGS_VERSION = 2;

/** Total de raciones previstas de una comida (harinas + verduras + fruta). */
export function planTotal(plan?: RationPlan | null): number {
  return (plan?.harinas ?? 0) + (plan?.verduras ?? 0) + (plan?.fruta ?? 0);
}

export function makeDefaultModel(): PredictModel {
  return { diaMin: 300, peakMin: 75, carbMin: 180, carbMinFat: 240 };
}

export function makeDefaultSettings(): Settings {
  return {
    version: SETTINGS_VERSION,
    dailyCalories: null,
    carbPercent: 50,
    dailyRapid: null,
    dailyLenta: null,
    isf: null,
    targetGlucose: 150,
    model: makeDefaultModel(),
    injections: [
      { id: 'desayuno', name: 'Desayuno', kind: 'rapida', maxUnits: 20 },
      { id: 'mediamanana', name: 'Media mañana', kind: 'rapida', maxUnits: 20, optional: true },
      { id: 'comida', name: 'Comida', kind: 'rapida', maxUnits: 20 },
      { id: 'merienda', name: 'Merienda', kind: 'rapida', maxUnits: 20 },
      { id: 'cena', name: 'Cena', kind: 'rapida', maxUnits: 20 },
      { id: 'lenta', name: 'Insulina lenta', kind: 'lenta', maxUnits: 40 },
    ],
    doseStep: 0.5,
    gramsPerRation: 10,
    unitsPerRation: 1,
  };
}

/**
 * Pone al día unos ajustes guardados con una versión anterior sin perder nada:
 *  - v2: añade "Media mañana" (opcional) tras el desayuno y los campos nuevos.
 * Devuelve true si ha cambiado algo (para guardarlos).
 */
export function migrateSettings(ajustes: Settings): boolean {
  let changed = false;
  const ajustesPorDefecto = makeDefaultSettings();
  if ((ajustes.version ?? 1) < 2) {
    if (!ajustes.injections.some((inyeccion) => inyeccion.id === 'mediamanana')) {
      const indiceDesayuno = ajustes.injections.findIndex((inyeccion) => inyeccion.id === 'desayuno');
      const posicionNueva = indiceDesayuno >= 0 ? indiceDesayuno + 1 : Math.min(1, ajustes.injections.length);
      ajustes.injections.splice(posicionNueva, 0, { id: 'mediamanana', name: 'Media mañana', kind: 'rapida', maxUnits: 20, optional: true });
    }
    ajustes.version = 2;
    changed = true;
  }
  for (const campo of ['dailyCalories', 'carbPercent', 'dailyRapid', 'dailyLenta', 'isf', 'targetGlucose'] as const) {
    if (ajustes[campo] === undefined) {
      (ajustes as unknown as Record<string, unknown>)[campo] = ajustesPorDefecto[campo];
      changed = true;
    }
  }
  // Ya no hay elección de regla: el factor de sensibilidad usa siempre la constante 1700
  if ('isfRule' in (ajustes as object)) {
    delete (ajustes as { isfRule?: number }).isfRule;
    changed = true;
  }
  if (!ajustes.model) {
    ajustes.model = makeDefaultModel();
    changed = true;
  }
  return changed;
}

/**
 * Las mediciones intermedias ya no cuelgan de la insulina lenta: se reasignan a la
 * última comida de rápida anterior ("Mediciones post cena"). Se aplica al leer un día.
 */
/** Identificador de las mediciones previas a la primera comida (madrugada o antes del desayuno): no cuelgan de ninguna administración. */
export const PRE_ID = 'pre';

export function normalizeExtras(day: DayRecord): void {
  for (const medicionExtra of day.extras) {
    const indiceComida = day.meals.findIndex((comida) => comida.injectionId === medicionExtra.afterInjectionId);
    if (indiceComida < 0 || day.meals[indiceComida].kind !== 'lenta') continue;
    for (let indiceAnterior = indiceComida - 1; indiceAnterior >= 0; indiceAnterior--) {
      if (day.meals[indiceAnterior].kind === 'rapida') {
        medicionExtra.afterInjectionId = day.meals[indiceAnterior].injectionId;
        break;
      }
    }
  }
}

export function newMeal(inyeccion: InjectionDef): Meal {
  return {
    injectionId: inyeccion.id,
    name: inyeccion.name,
    kind: inyeccion.kind,
    optional: !!inyeccion.optional,
    before: { ...emptyReading(), units: null },
    foodTime: '',
    items: [],
    after: emptyReading(),
  };
}

export function newDay(date: string, ajustes: Settings): DayRecord {
  return { date, meals: ajustes.injections.map(newMeal), extras: [], activities: [] };
}

/**
 * Para hoy y días futuros, alinea el día con la configuración actual
 * (nuevas administraciones, nombres). Los días pasados no se tocan.
 */
export function syncDay(day: DayRecord, ajustes: Settings, today: string): DayRecord {
  if (day.date < today) return day;
  for (const inyeccion of ajustes.injections) {
    const comida = day.meals.find((comidaDelDia) => comidaDelDia.injectionId === inyeccion.id);
    if (!comida) {
      day.meals.push(newMeal(inyeccion));
    } else {
      comida.name = inyeccion.name;
      comida.kind = inyeccion.kind;
      comida.optional = !!inyeccion.optional;
    }
  }
  // Mismo orden que la pauta (las comidas que ya no existan quedan al final)
  const order = (id: string) => {
    const posicion = ajustes.injections.findIndex((inyeccionPauta) => inyeccionPauta.id === id);
    return posicion < 0 ? 999 : posicion;
  };
  day.meals.sort((primero, segundo) => order(primero.injectionId) - order(segundo.injectionId));
  return day;
}

export const FOOD_GROUPS = [
  'Azúcares y cacaos',
  'Bebidas',
  'Cereales, pasta y pan',
  'Chuches',
  'Legumbres',
  'Hortalizas con hidratos',
  'Fruta',
  'Frutos secos',
  'Lácteos',
  'Postres',
  'Proteínas y grasas (sin hidratos)',
  'Repostería',
  'Salsas',
  'Verduras verdes (sin hidratos)',
  'Otros',
] as const;

// Mismo orden que FOOD_GROUPS. Algunas constantes aún no se usan en los alimentos por defecto, pero se dejan para cuando se añadan.
const [GRUPO_AZUCARES, GRUPO_BEBIDAS, GRUPO_CEREALES, GRUPO_CHUCHES, GRUPO_LEGUMBRES, GRUPO_HORTALIZAS, GRUPO_FRUTA, GRUPO_FRUTOS_SECOS, GRUPO_LACTEOS, GRUPO_POSTRES, GRUPO_PROTEINAS, GRUPO_REPOSTERIA, GRUPO_SALSAS, GRUPO_VERDURAS] = FOOD_GROUPS;
void [GRUPO_AZUCARES, GRUPO_BEBIDAS, GRUPO_CHUCHES, GRUPO_FRUTOS_SECOS, GRUPO_POSTRES, GRUPO_REPOSTERIA, GRUPO_SALSAS]; // evita el aviso de «variable sin usar»

const crearAlimento = (id: string, name: string, group: string, carbsPer100g: number): Food => ({ id, name, group, carbsPer100g });

/**
 * Valores ORIENTATIVOS de hidratos de carbono por 100 g (alimento cocido/preparado
 * salvo indicación). Proceden de composiciones medias habituales y son totalmente
 * editables en la pantalla "Alimentos": contrástalos con la tabla de raciones que use
 * vuestro equipo de endocrinología.
 */
export function makeDefaultFoods(): Food[] {
  return [
    crearAlimento('pasta-cocida', 'Pasta cocida', GRUPO_CEREALES, 25),
    crearAlimento('arroz-cocido', 'Arroz cocido', GRUPO_CEREALES, 28),
    crearAlimento('cuscus-cocido', 'Cuscús cocido', GRUPO_CEREALES, 23),
    crearAlimento('pan-blanco', 'Pan blanco', GRUPO_CEREALES, 50),
    crearAlimento('pan-integral', 'Pan integral', GRUPO_CEREALES, 43),
    crearAlimento('pan-molde', 'Pan de molde', GRUPO_CEREALES, 49),
    crearAlimento('galletas-maria', 'Galletas tipo María', GRUPO_CEREALES, 75),
    crearAlimento('copos-maiz', 'Copos de maíz (cereales)', GRUPO_CEREALES, 84),

    crearAlimento('lentejas-cocidas', 'Lentejas cocidas', GRUPO_LEGUMBRES, 18),
    crearAlimento('garbanzos-cocidos', 'Garbanzos cocidos', GRUPO_LEGUMBRES, 21),
    crearAlimento('alubias-cocidas', 'Alubias cocidas', GRUPO_LEGUMBRES, 18),
    crearAlimento('guisantes-cocidos', 'Guisantes cocidos', GRUPO_LEGUMBRES, 11),

    crearAlimento('patata-cocida', 'Patata cocida', GRUPO_HORTALIZAS, 17),
    crearAlimento('patata-frita', 'Patatas fritas (caseras)', GRUPO_HORTALIZAS, 33),
    crearAlimento('boniato-cocido', 'Boniato cocido', GRUPO_HORTALIZAS, 20),
    crearAlimento('zanahoria-cocida', 'Zanahoria cocida', GRUPO_HORTALIZAS, 7),
    crearAlimento('remolacha-cocida', 'Remolacha cocida', GRUPO_HORTALIZAS, 9),
    crearAlimento('maiz-dulce', 'Maíz dulce', GRUPO_HORTALIZAS, 17),
    crearAlimento('calabaza-cocida', 'Calabaza cocida', GRUPO_HORTALIZAS, 6),

    crearAlimento('manzana', 'Manzana', GRUPO_FRUTA, 12),
    crearAlimento('platano', 'Plátano', GRUPO_FRUTA, 21),
    crearAlimento('naranja', 'Naranja', GRUPO_FRUTA, 9),
    crearAlimento('mandarina', 'Mandarina', GRUPO_FRUTA, 10),
    crearAlimento('pera', 'Pera', GRUPO_FRUTA, 12),
    crearAlimento('melocoton', 'Melocotón', GRUPO_FRUTA, 9),
    crearAlimento('kiwi', 'Kiwi', GRUPO_FRUTA, 11),
    crearAlimento('uvas', 'Uvas', GRUPO_FRUTA, 16),
    crearAlimento('fresas', 'Fresas', GRUPO_FRUTA, 6),
    crearAlimento('sandia', 'Sandía', GRUPO_FRUTA, 7),
    crearAlimento('melon', 'Melón', GRUPO_FRUTA, 6),

    crearAlimento('leche', 'Leche', GRUPO_LACTEOS, 5),
    crearAlimento('yogur-natural', 'Yogur natural', GRUPO_LACTEOS, 5),
    crearAlimento('yogur-azucarado', 'Yogur azucarado / de sabores', GRUPO_LACTEOS, 14),
    crearAlimento('queso', 'Queso', GRUPO_LACTEOS, 0),

    crearAlimento('pollo', 'Pollo', GRUPO_PROTEINAS, 0),
    crearAlimento('ternera', 'Ternera', GRUPO_PROTEINAS, 0),
    crearAlimento('cerdo', 'Cerdo', GRUPO_PROTEINAS, 0),
    crearAlimento('pescado-blanco', 'Pescado blanco', GRUPO_PROTEINAS, 0),
    crearAlimento('salmon', 'Salmón', GRUPO_PROTEINAS, 0),
    crearAlimento('atun', 'Atún', GRUPO_PROTEINAS, 0),
    crearAlimento('huevo', 'Huevo', GRUPO_PROTEINAS, 0),
    crearAlimento('jamon-cocido', 'Jamón cocido', GRUPO_PROTEINAS, 0),
    crearAlimento('aceite-oliva', 'Aceite de oliva', GRUPO_PROTEINAS, 0),

    crearAlimento('brocoli', 'Brócoli', GRUPO_VERDURAS, 0),
    crearAlimento('judias-verdes', 'Judías verdes', GRUPO_VERDURAS, 0),
    crearAlimento('espinacas', 'Espinacas', GRUPO_VERDURAS, 0),
    crearAlimento('acelgas', 'Acelgas', GRUPO_VERDURAS, 0),
    crearAlimento('lechuga', 'Lechuga', GRUPO_VERDURAS, 0),
    crearAlimento('calabacin', 'Calabacín', GRUPO_VERDURAS, 0),
    crearAlimento('esparragos', 'Espárragos', GRUPO_VERDURAS, 0),
    crearAlimento('pepino', 'Pepino', GRUPO_VERDURAS, 0),
  ];
}
