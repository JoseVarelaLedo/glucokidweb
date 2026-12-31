# GlucoKid

Registro de glucemias, comidas y actividad física + calculadora de raciones e insulina rápida.
Angular 20 · multiusuario con roles · móvil primero (con interruptor "Vista PC") · datos en Firebase (Firestore) · alojado en Netlify.

## Probar en local

```bash
npm install
npm start          # http://localhost:4200
# o, en su defecto:
ng serve
```

Sin configurar Firebase funciona en **modo local**: los datos se guardan solo en el navegador del dispositivo.

## Activar Firebase (datos sincronizados, varios usuarios y roles)

1. [console.firebase.google.com](https://console.firebase.google.com) → crear proyecto.
2. **Firestore Database** → crear base de datos (región europea, p. ej. `eur3`).
3. **Authentication** → método *Correo/contraseña* → activar.
4. Configuración del proyecto → *Tus apps* → Web → copiar la configuración en `src/app/core/firebase.config.ts`
   (cópiala de la plantilla `firebase.config.example.ts`; ver «Configuración propia y repositorio»).
5. Firestore → *Reglas*: pegar el contenido de `firestore.rules` y publicar.
6. **Crear el primer administrador (una sola vez, a mano):**
   - Authentication → *Users* → *Add user* (tu correo y contraseña). Copia su **UID**.
   - Firestore → *Iniciar colección* `users` → ID de documento = ese **UID** → campos:
     `email` (string), `name` (string), `role` = `admin` (string), `active` = `true` (boolean).
7. Entra en la app con esa cuenta: en **Usuarios** puedes crear el resto (un usuario por niño, o los que queráis) y ver los datos de cualquiera con el selector «Niño».

### Seguridad

- Las contraseñas las gestiona Firebase Authentication (guardadas con hash, nunca en claro).
- Firestore cifra los datos en tránsito (HTTPS) y en reposo.
- Cada usuario solo lee y escribe `users/{su uid}/…` (sus días, su catálogo de alimentos y sus ajustes); los administradores acceden a todos. Esto lo imponen las **reglas de Firestore en el servidor**, no la interfaz.
- Un usuario no puede cambiar su propio rol (solo los administradores escriben en `users/{uid}`).
- Al cerrar sesión se borra la caché local del navegador.
- Los administradores no ven las contraseñas de nadie; pueden enviar un correo de restablecimiento.

## Configuración propia y repositorio

Dos ficheros contienen la configuración de **tu** proyecto y **no se suben a Git** (están en `.gitignore`):

| Fichero | Contiene | Plantilla (sí se sube) |
|---|---|---|
| `src/app/core/firebase.config.ts` | configuración web de Firebase (`apiKey`, `projectId`…) | `firebase.config.example.ts` |
| `src/app/core/push.config.ts` | clave pública VAPID de los avisos push | `push.config.example.ts` |

No son secretos (la seguridad la dan el inicio de sesión y las reglas de Firestore), pero identifican tu proyecto.
Hay dos formas de tenerlos:

- **En tu equipo**: copia cada `*.example.ts` quitando `.example` y rellena los valores.
- **Generados automáticamente**: `scripts/write-config.mjs` (se ejecuta solo antes de `npm start` y `npm run build`) los crea desde
  variables de entorno **solo si no existen**. Así funciona Netlify. Variables: `FIREBASE_API_KEY`, `FIREBASE_AUTH_DOMAIN`,
  `FIREBASE_PROJECT_ID`, `FIREBASE_STORAGE_BUCKET`, `FIREBASE_MESSAGING_SENDER_ID`, `FIREBASE_APP_ID` y, para los avisos push,
  `FIREBASE_VAPID_KEY`. En Netlify, si faltan `FIREBASE_API_KEY` o `FIREBASE_PROJECT_ID`, el despliegue falla con un mensaje claro.
  En local, si faltan, se crea una configuración vacía y la app arranca en modo local.

Lo que **nunca** debe subirse: el `.json` de la cuenta de servicio de Firebase (solo en la variable `FIREBASE_SERVICE_ACCOUNT`
de Netlify), ficheros `.env` y las copias de seguridad descargadas desde Ajustes (datos de salud). El repositorio puede ser **público** (incluido `firestore.rules`, que no contiene secretos) siempre que no se suba ninguno de esos ficheros ni datos de salud;
si tienes dudas, hazlo **privado**.

## Desplegar en Netlify

- **Con GitHub (recomendado)**: sigue `GITHUB-NETLIFY.md` (subir el repositorio, enlazarlo con Netlify, variables de entorno y dominio autorizado en Firebase).
  `netlify.toml` ya define el build `npm run build`, la carpeta `dist/glucokid/browser`, la redirección SPA y la función de avisos.
- Sin Git: `npm run build` y arrastrar la carpeta `dist/glucokid/browser` a Netlify Drop (añade también un fichero `_redirects` con
  `/* /index.html 200`). **Así no se publican las funciones**, por lo que no habrá avisos push.
- En Firebase → Authentication → *Settings → Authorized domains*, añadir el dominio de Netlify.

## Estructura

- `core/glucose.ts` reglas de clasificación (hipo, tendencias, estable, hiper).
- `core/dose.ts` cálculo de dosis (preparado para añadir factores de corrección como `DoseAdjustment`).
- `core/probabilidad-por-azar.ts` prueba de Fisher y corrección por comparaciones múltiples (recomendaciones y patrones de alimentos).
- `core/predict.ts` modelo predictivo (insulina activa, absorción de hidratos a partir de raciones, desviaciones, patrones).
- `core/evolution.ts` estadísticas y tendencia por semana, mes y año.
- `core/calibration.ts` y `core/calibration.service.ts` fiabilidad del sensor frente a las glucemias capilares.
- `core/day-text.ts` resumen de un día en texto plano para compartirlo; el panel es `shared/day-export.ts`.
- `core/food-patterns.ts` alimentos que se repiten con subidas o bajadas de glucemia.
- `core/recommendations.ts` recomendaciones al terminar el día, la semana, el mes o el año; pantalla `pages/recomendaciones`.
- `core/predictor-eval.ts` (precisión de la previsión y bandas de incertidumbre), `core/agp.ts` (informe: tiempo en rango, GMI, CV, AGP), `core/overnight.ts` (noches y ayunas) y
  `core/analysis.service.ts`; pantallas `shared/report.ts` y `shared/glucose-profile.ts`.
- `core/exercise-fit.ts` aprendizaje del efecto del ejercicio físico sobre la curva prevista (se enlaza desde `core/model-fit.ts`).
- `core/sensor-expiry.ts` y `core/sensor-expiry.service.ts` aviso de caducidad del sensor (banner en `app.html`).
- `core/libre-csv.ts` (lectura del CSV del sensor) y `core/libre-import.ts` (serie por día, unión sin duplicados, estadísticas); `shared/sensor-import.ts` es la pantalla de importación.
- `shared/food-calendar.ts` calendario de cada alimento (días en los que se ha tomado), dentro de la pantalla de *Alimentos*.
- `core/records-xlsx.ts` (Excel mensual: lectura y plantilla con el catálogo), `core/xlsx-zip.ts` (abrir y escribir `.xlsx` sin librerías), `core/records-csv.ts` (validación, y CSV de la plantilla anterior), `shared/records-import.ts` (pantalla de importación, en *Ajustes*) y `public/plantilla-glucokid.xlsx` (plantilla de Excel).
- `core/foods-io.ts` importación y exportación del catálogo de alimentos en JSON.
- `core/stores.ts` almacenamiento local y Firestore (`days/{fecha}`, `config/settings`, `config/foods`).
- `core/util.ts` utilidades de fechas; aquí está `CLOSE_GRACE_HOURS` (margen de cierre de los días).
- `shared/` componentes reutilizables: selector de alimentos (`food-picker`), instantánea de un día cerrado (`day-snapshot`),
  curva del día (`day-curve`, `glucose-chart`), evolución (`evolution`) y fiabilidad del sensor (`monitor-panel`, `monitor-hint`).
- `pages/` registro, recomendaciones, calculadora, alimentos, docs, usuarios, ajustes.
- Guías: `COMPARTIR-NINO.md` (varias cuentas para un niño), `NUEVO-NINO.md` (añadir un niño y cómo se identifica), `PUSH.md`, `GITHUB-NETLIFY.md`, `MIGRACION.md`.
- `scripts/write-config.mjs` genera los ficheros de configuración propios desde variables de entorno.
- `netlify/functions/` función que envía los avisos push.

## Novedades de esta versión

- **Media mañana** opcional entre desayuno y comida; las mediciones posteriores a la insulina lenta desaparecen
  (las intermedias son «Mediciones post desayuno/comida/…» y admiten nota y raciones adicionales).
- **Ajustes**: calorías diarias (% de hidratos), insulina diaria rápida/lenta y cálculo del factor de sensibilidad
  (constante única 1700 ÷ insulina diaria total), unidades por defecto de cada administración, glucemia objetivo (150 por defecto) y parámetros del modelo.
- **Calculadora**: pestaña «Corrección por hiperglucemia»: (glucemia − objetivo) ÷ factor, redondeado a enteros.
- **Curva del día** (botón al final del registro): glucemia medida y prevista con insulina y raciones previas,
  desviaciones y recomendaciones por comida, y búsqueda de patrones en 14 días. Es solo informativo.
- **Cuentas compartidas**: varias cuentas usan los datos de un mismo niño (`dataUid` en `users/{uid}`, desde *Usuarios*).
  Las personas se dan de alta **por invitación**: el administrador genera un enlace de un solo uso (`/unirse/<código>`) y la persona
  crea su propia cuenta. Guía en `COMPARTIR-NINO.md`. Requiere publicar las reglas de `firestore.rules`.
- **Avisos**: si alguien guarda una hipoglucemia (<70) o hiperglucemia (>350), el resto lo ve al instante
  (banner, sonido, vibración, notificación) si tiene la app abierta. **Con la app cerrada**, notificaciones push
  (Firebase Cloud Messaging + función de Netlify), también en el plan gratuito: configúralo con `PUSH.md`.
- **Docs**: sube ficheros Markdown; cada uno tiene su URL (`/docs/<nombre>`); enlaces, correos y teléfonos son
  pulsables. Hace falta iniciar sesión (los datos son del niño). Se sanea el contenido (sin scripts ni imágenes).
- Al actualizar desde la versión anterior, lee `MIGRACION.md` (qué respaldar y qué reglas publicar).

## Novedades desde la v2.0.0

### Varios niños por cuenta

- Una cuenta puede acceder a **varios niños** (p. ej. unos abuelos con varios nietos): **Usuarios → «Niños a los que accede»**. Cada niño se identifica por su
  **nombre de niño** (`kidName`, distinto del nombre de la persona de la cuenta; se edita en *Usuarios*); la cuenta ve un selector **Niño** (o «Datos de Ana» si solo es uno). Los avisos push llegan de todos sus niños e indican de cuál. Ver `NUEVO-NINO.md`.
- Requiere **publicar las reglas de `firestore.rules`** (nuevo campo `dataUids` en el perfil) y volver a desplegar la función de avisos.

### Raciones

- **Raciones previstas por comida** (harinas, verduras, fruta) configurables en *Ajustes*; se muestran como leyenda en el registro y en la calculadora.
  Para las cuentas de hidratos (comparación con las raciones anotadas, total al día frente a la referencia por calorías, previsión) solo cuentan **harinas + fruta**: las verduras no cuentan, igual que los alimentos sin hidratos en las raciones anotadas.
- En el registro, cada alimento se anota en **raciones** (de cuarto en cuarto de ración); el modelo predictivo parte de ellas para calcular la desviación
  y las propuestas de corrección. Los registros antiguos con texto libre («200 g») siguen contando mediante el catálogo.
- **Gramos por ración de cada alimento** (*Alimentos*): una ración son los gramos de hidratos de *Ajustes* (10 g por defecto). Lo que se guarda
  sigue siendo «hidratos por 100 g»; los gramos por ración se derivan de ahí y se recalculan en ambos sentidos.

### Días pasados cerrados

- Un día anterior se abre como **instantánea de solo lectura**: mediciones, comidas y raciones, insulina, mediciones post-comida con sus notas,
  actividad con incidencias y curva de glucemia.
- Hay un margen tras la medianoche (3 h por defecto) para completar la última medición; se cambia con `CLOSE_GRACE_HOURS` en `core/util.ts`
  (0 = cierre a las 00:00).
- Solo los administradores (o el modo local) pueden reabrir un día («Editar de todos modos» / «Volver a bloquear»).
- El bloqueo es **de la interfaz**: las reglas de Firestore no lo imponen.

### Selector de alimentos

- En ordenador, desplegable con **búsqueda** (sin distinguir acentos, con teclado y ratón, agrupado por tipo de alimento).
- En móviles y tabletas (puntero táctil) se usa el **selector nativo** del sistema, agrupado, con la opción «Otro alimento (escribir)…» en el registro.

### Evolución por semana, mes y año

- En *Registro* hay pestañas **Día · Semana · Mes · Año · Sensor**. Semana (lunes a domingo), mes y año naturales, con navegación entre periodos.
- Resumen de **tendencia** frente al periodo anterior (mejora, empeora o estable según el % de mediciones en rango, con avisos sobre hipoglucemias,
  variabilidad y cambio de la media), indicadores (mediciones, media, % en rango, hipoglucemias, variabilidad, insulina rápida y lenta diaria),
  gráficas (glucemia media y mínimo–máximo, reparto por zonas e insulina rápida) y tablas.
- Solo es informativo: las mediciones son puntuales, no un sensor continuo. La vista de año lee los registros de dos años (unos 700 documentos).

### Alimentos en JSON

- *Alimentos → Importar o exportar (JSON)*. El archivo lleva, de cada alimento, `name`, `group`, `gramsPerRation` (gramos del alimento que aportan
  una ración) y `carbsPer100g`; basta con uno de los dos últimos. Si vienen los dos y no coinciden, manda `carbsPer100g`.
- La importación **valida y muestra una vista previa** (nuevos, actualizados, sin cambios y entradas descartadas con el motivo) antes de aplicar, y puede
  *añadir y actualizar* o *reemplazar todo* (con confirmación). Se limita a 1 MB y 2000 alimentos.

```json
{
  "app": "glucokid-alimentos",
  "version": 1,
  "carbsPerRation": 10,
  "foods": [
    { "name": "Pasta cocida", "group": "Cereales, pasta y pan", "gramsPerRation": 40, "carbsPer100g": 25 }
  ]
}
```

**Grupos de alimentos actuales** (`FOOD_GROUPS` en `core/defaults.ts`):

- Azúcares y cacaos
- Bebidas
- Cereales, pasta y pan
- Chuches
- Legumbres
- Hortalizas con hidratos
- Fruta
- Frutos secos
- Lácteos
- Postres
- Proteínas y grasas (sin hidratos)
- Repostería
- Salsas
- Verduras verdes (sin hidratos)
- Otros

Al importar, un grupo que no esté en la lista se acepta tal cual; si falta, el alimento va a «Otros». El grupo «Proteínas y grasas (sin hidratos)» se reconoce
por su nombre (alarga la absorción en la curva prevista): si lo renombras, actualiza también `FAT_GROUP` en `core/predict.ts`.

- La copia de seguridad completa (días, ajustes, alimentos y docs) sigue en *Ajustes → Copia de seguridad*.

### Calendario de cada alimento

- En *Alimentos*, al abrir un alimento aparece, bajo sus datos, un calendario con la leyenda «Días en los que se ha ingerido este alimento». Los días en los que consta se marcan en **rojo**
  y debajo se cuenta cuántas **veces** y en cuántos **días** ha aparecido ese mes. Al pulsar un día marcado se abre ese día en el *Registro* (`/registro?fecha=AAAA-MM-DD`).
- Solo se leen los datos del **mes que se está viendo** (como mucho unos 30 documentos, una vez por mes mientras el editor está abierto); si el historial de la sesión ya estaba cargado, se usa para pintar el mes al instante.
- Las comidas guardan el alimento **por su nombre**, no por identificador, así que se reconoce como en el resto de la app (coincidencia por nombre, aunque no sea exacta). Si renombras un alimento,
  los días anotados con el nombre anterior dejan de marcarse.

### Fiabilidad del sensor frente al capilar

- Pestaña **Sensor** del registro. Cada capilar con una lectura del sensor a menos de 10 minutos forma un **par**; de los pares se aprende, con
  estadística robusta y prudente, cuánto y en qué condiciones difiere el sensor del capilar (nivel de glucemia, flecha de tendencia y **día de vida del sensor**).
- **Cambio de sensor**: se anotan la **fecha y la hora** en la pestaña Sensor, al **sincronizar** el sensor nuevo (no al colocarlo). Los cambios ya anotados se pueden **editar**, por ejemplo para añadirles la hora.
  Las fechas se guardan en `settings.sensors` y las horas en `settings.sensorChangeTimes` (por fecha); un cambio antiguo sin hora sigue valiendo. El registro muestra «sensor día N». Es **siempre manual**: no se deduce del CSV.
- **Avisos de caducidad** (`core/sensor-expiry.ts`): con la hora anotada, el sensor caduca **15 × 24 horas** después, y se avisa:
  1. el **día anterior**, desde las 8:00;
  2. **18 horas antes**: hay que ir colocando el nuevo;
  3. el **mismo día**, desde las 8:00 (salvo que ya toque uno de los dos siguientes);
  4. **1 hora y media antes**: preparar la sincronización, porque el nuevo tarda 60 minutos en funcionar;
  5. **1 hora antes**: momento límite para sincronizarlo.

  Cada aviso se notifica **una sola vez**. Si pasa sin anotar el cambio, no hay más notificaciones: solo un banner dentro de la app, durante 3 días, de que ha caducado. Al anotar el cambio nuevo, los avisos del viejo desaparecen.
  Sin la hora, solo avisa por días naturales (el día 14 y el 15; el día del cambio es el 1) y pide que se añada. Sin ningún cambio anotado no hay avisos.
  Con la app abierta salen como **banner** (se puede cerrar; vuelve en la etapa siguiente) y como notificación si el navegador tiene permiso. **Con la app cerrada solo llegan si se publica la función programada**
  `netlify/functions/sensor-expiry-notify.mjs` (ver `doc/PUSH.md`). Los tiempos son constantes al principio de `core/sensor-expiry.ts`.
- El aprendizaje se **valida con datos que aún no había visto** (comprobación «hacia delante»). Solo cuando mejora de verdad el error del sensor
  (con al menos 50 pares y 20 comprobaciones) aparecen **avisos bajo las lecturas del sensor**; antes, la pestaña solo muestra el progreso.
  Si el sensor y el capilar no difieren de forma predecible, lo dice y no avisa. Es preferible tardar meses a avisar con pocos datos.
- El modelo predictivo **no se usa para corregir** el sensor: solo se contrasta con el capilar para comparar su error.
- Los parámetros (pares mínimos, ventana de 180 días, separación máxima…) están al principio de `core/calibration.ts`.
- Es informativo: no sustituye al capilar ni a la valoración del equipo médico, y nunca modifica ni oculta un aviso de hipoglucemia del sensor.

### Importar el CSV del sensor

- Pestaña **Sensor → Importar datos del sensor**. Se sube el CSV de glucosa que se descarga de la web del sensor (FreeStyle Libre / LibreView, en español o inglés;
  UTF-8 o Windows-1252; mg/dL o mmol/L). Se puede repetir cada semana: **importar el mismo archivo dos veces no cambia nada**.
- Solo se importa el **historial continuo**. Se guarda como una serie por día (`sensor` dentro del documento del día, pares `[minuto, mg/dL]`) y se dibuja como una
  línea fina en la **curva de glucemia** del día y de las instantáneas de días cerrados, con media, mínimo, máximo y % en rango. **No rellena ni modifica** las mediciones
  anotadas a mano, ni intervienen en dosis o previsiones.
- No se importan escaneos, glucemias de tira, insulina, comidas ni notas. La primera línea del archivo (que lleva el nombre del niño) y el nombre del archivo no se leen,
  no se muestran y no se guardan.
- **Pares automáticos con el capilar**: cada capilar anotado que no tenga una lectura del sensor anotada a mano a menos de 10 minutos se empareja con la serie importada
  (se interpola entre la lectura anterior y la posterior, o se usa la más cercana dentro de ±10 min; si el sensor no tenía datos en esa ventana, no hay par). La **flecha** de esos
  pares es **calculada** con la pendiente de los 15 minutos anteriores (umbrales de 1 y 2 mg/dL por minuto), no la que mostraba la aplicación. En la tabla de la pestaña Sensor se marcan con «csv».
  Cada capilar forma como mucho un par, y se sigue exigiendo la validación con datos nuevos antes de mostrar avisos.
- Los «eventos» del archivo **no se leen**: el cambio de sensor se anota siempre **a mano** en la pestaña **Sensor**, porque el archivo no indica con certeza qué son y, con el historial, la lista sería inmanejable.
- **Punto que recorre la curva** (como en LibreLink): al pasar el ratón, o al tocar y arrastrar el dedo, por la gráfica del día aparece una guía vertical con un punto y un recuadro
  con la **hora y el valor** de la lectura del sensor más cercana. Con el teclado: flechas (con Mayús salta 1 h), Inicio, Fin y Escape. Donde el sensor no tiene datos
  (más de 20 min sin lectura) no se muestra ningún valor. Si el día no tiene serie del sensor, recorre las mediciones anotadas.
- En las **mediciones intermedias**, la opción por defecto es ahora **Capilar** y después Sensor.
- **Copiar datos entre administraciones** (Registro): en cada comida, **Igual que la insulina** pone como hora de comer la del pinchazo (la glucemia de partida ya es la de esa administración).
  En la insulina lenta, **Mismos datos que** copia la hora, la glucemia y la flecha de la administración de rápida que se elija; las unidades no se copian.
- Cada día importado ocupa unos pocos KB (hasta 288 lecturas de 5 minutos); no hace falta cambiar las reglas de Firestore.

### Exportar un día como texto

- En *Registro → Día*, al final del día (abierto o cerrado), **Exportar día** prepara un resumen en **texto plano**: fecha y, en orden cronológico, insulina (hora, unidades y glucemia),
  comidas (hora, alimentos con raciones y glucemia al terminar), mediciones intermedias y actividad física, con sus notas e incidencias. Lo que no se anotó no aparece.
- El texto se puede retocar antes de enviarlo; los retoques no cambian el registro. No incluye el nombre de la persona ni la serie continua del sensor.
- **Sin acoplarse a ninguna aplicación**: *Compartir…* abre el menú del sistema operativo (WhatsApp, Telegram, correo… según lo que haya instalado). También se puede copiar, guardar como `.txt` o imprimir.
  *Compartir…* necesita HTTPS (o `localhost`) y un navegador que lo admita; en Firefox de escritorio no aparece y quedan las otras tres opciones.
- Una medición post cena anotada pasada la medianoche sale detrás de la cena, con la indicación «(día siguiente)».
- El texto se genera en `core/day-text.ts`, que no sabe cómo se va a enviar; el panel es `shared/day-export.ts`.

### Importar anotaciones desde Excel (sin JSON)

- Pensado para quien copia de una libreta: *Ajustes → Importar anotaciones desde Excel → Descargar plantilla del mes*. El Excel tiene **una pestaña por día (1 a 31)** con el esqueleto completo:
  mediciones antes del desayuno, cinco comidas (pinchazo, hasta 8 alimentos con raciones, fin de comida y 8 mediciones posteriores), insulina lenta y 4 actividades físicas. El mes y el año se eligen una sola vez, en «Inicio».
- Al descargarla, la aplicación pone en el desplegable los alimentos del catálogo actual y los nombres de las administraciones de Ajustes (caben 5 de rápida y 1 lenta; si hay más, se avisa).
- El Excel se sube **tal cual, sin pasar por CSV**. Los días vacíos se ignoran. Lo ocurrido después de medianoche se anota en el día siguiente, en «Antes del desayuno».
- Se sigue admitiendo el **CSV de la plantilla anterior** (una fila por anotación).
- Las casillas tienen posición fija: si se cambia el diseño del Excel hay que cambiar también las constantes de `core/records-xlsx.ts`.
- Los alimentos se reconocen con el catálogo de *Alimentos*; si no están, se guardan tal como se escriben (cuentan como se anotan) y la vista previa los lista.
- **Vista previa antes de importar**: filas leídas, días listos, días que ya tienen anotaciones y días con errores (con la pestaña o la fila y el motivo: fecha, hora, glucemia fuera de 20–600, unidades por encima del máximo de la administración, momento o flecha desconocidos…).
  Un día con algún error **no se importa entero**, para no dejar días a medias. Los avisos (unidades que no son múltiplo del paso, falta de raciones…) se importan igualmente.
- **Los días que ya tienen anotaciones no se tocan** por defecto; se pueden reemplazar marcando una casilla y confirmando. La serie continua del sensor del día se conserva siempre.
- Límites: 5000 filas y 366 días por archivo; no se admiten fechas futuras. Es una lectura por día del archivo (para saber si ya tiene datos) y una escritura por día importado.
- No dispara avisos a los demás cuidadores (son anotaciones antiguas), no cambia dosis ni Ajustes, y tras importar se refresca el historial que usan el informe y la previsión.

### Mediciones de madrugada o antes del desayuno

- En *Registro*, encima de la primera comida, el botón **«+ Medición antes del desayuno»** añade una medición previa (capilar por defecto, con hora, glucemia, flecha y nota).
  Se guarda en el día (`afterInjectionId: "pre"`), no cuelga de ninguna administración y sale en la curva, en las estadísticas, en la fiabilidad del sensor y en las instantáneas de días cerrados.

### Flecha opcional y alimentos sin hidratos

- En cada administración solo son obligatorias la **hora**, la **glucemia** y las **unidades**. La **flecha** del sensor es opcional (un capilar no la tiene, y la glucemia
  puede anotarse después leyéndola de la gráfica). Sin flecha, la lectura se clasifica solo por su valor.
- Un alimento **sin hidratos en el catálogo** (0 g por 100 g: brócoli, pollo, aceite…) **no suma raciones**, aunque se anoten. Lo aplican el total «Anotado», la previsión de la curva,
  la comparación con las raciones previstas, las instantáneas y las raciones por día de Evolución. Un alimento que **no está en el catálogo** se cuenta tal como se anota, porque no se puede saber.
  Si le pones hidratos a un alimento en *Alimentos*, vuelve a contar.

### La previsión: qué aprende y límites de seguridad

- La **forma** del modelo es fija (curvas de insulina y de absorción de hidratos con los datos de *Ajustes*), pero la previsión se **contrasta y se corrige con las curvas reales del sensor** de cinco maneras:
  1. **Filtro de Kalman** (`core/kalman.ts`). Con las lecturas posteriores al ancla (serie del CSV del sensor y mediciones anotadas) se estima, minuto a minuto, cuánto se aparta la realidad de la previsión
     y a qué velocidad cambia esa diferencia. Cada lectura corrige el estado según su ruido (sensor ≈ ±10 mg/dL, medición anotada ≈ ±6; una lectura muy atípica pesa menos) y la parte futura de la curva se corrige con ello:
     la diferencia se desvanece despacio (≈ 4 h) y la tendencia en minutos (≈ 20 min). Sin lecturas, la curva vuelve al modelo. La previsión original se conserva para evaluar el modelo.
  2. **Ajuste con el historial y por franjas del día** (`core/model-fit.ts`). Con al menos **5 comidas con curva del sensor** (hora, dosis y raciones anotadas, sin ejercicio cerca ni hidratos sin dosis) se estiman dos factores:
     uno para el efecto de los hidratos y otro para el de la insulina (mínimos cuadrados, atraídos hacia 1 y limitados a 0,25–1,6, con pesos que reducen el efecto de valores atípicos).
     Después se ajusta **cada franja** (mañana hasta las 11 h, mediodía 11–17 h, tarde y noche desde las 17 h) por separado, atraída hacia el ajuste general, porque la sensibilidad cambia a lo largo del día
     (mínimo 4 comidas por franja). Tanto el ajuste general como el de cada franja **solo se activan si mejoran el error en validación cruzada** (se ajusta sin una comida y se mide en ella), al menos un 3 %.
     Solo vale con los mismos Ajustes con los que se calculó. **No cambia Ajustes ni la calculadora**: solo la curva prevista. Se ve en *Ajustes*, «Ajuste de la previsión con las curvas del sensor».
     Esto corrige el caso típico de una dosis diaria pequeña, en la que 1700 ÷ dosis diaria da un factor de sensibilidad demasiado grande y la previsión se desploma.
  3. **Ejercicio físico** (`core/exercise-fit.ts`). Las comidas con actividad física en su intervalo (la actividad terminó en las 6 h previas o transcurre durante la comida; si falta la hora de fin se supone 1 h) no entran en el ajuste anterior,
     pero se estudian aparte: de lo que el sensor midió y el modelo no explicaba se aprenden dos coeficientes, en mg/dL por hora de actividad, uno para **durante** el ejercicio y otro para las **horas siguientes** (se acumula con constante de 2 h).
     Con ≥ 3 comidas de un mismo tipo de actividad (Fútbol, Natación…) ese tipo puede apartarse de la media (escala limitada a 0,3–2,5). Salvaguardas: los coeficientes se atraen hacia 0, se limitan, los atípicos pesan menos y **solo se incorporan a la curva con
     al menos 6 comidas con ejercicio, 4 actividades distintas y 30 puntos, y si mejoran el error en validación cruzada al menos un 5 %**. El efecto sobre la curva nunca pasa de ±90 mg/dL y las actividades que cruzan la medianoche se ignoran.
     La leyenda de la comida lo explica: «Ha habido actividad física (nombre, horas) en el intervalo que afecta a esta comida… Se han incorporado estos datos a la curva prevista tras N observaciones…»; si no se incorpora, distingue el motivo: «todavía no hay suficientes observaciones» (con las comidas y actividades que hay y las que hacen falta) o «hay N comidas con ejercicio, pero todavía no se ve un efecto claro y constante que mejore la previsión».
     Se ve en *Ajustes*, «Efecto del ejercicio en la previsión». Sigue aprendiendo con cada comida con ejercicio que se registra, y es solo informativo: nunca cambia dosis.
  4. **Límites de seguridad** (ver abajo).
  5. **Corrección con inteligencia artificial (opcional, desactivada)**, ver la sección siguiente.
  Aprende también la corrección sensor–capilar (pestaña *Sensor*), que solo se contrasta. Los patrones por alimentos tampoco cambian el cálculo.
  Las desviaciones entre lo medido y lo previsto se muestran para que se revisen los ajustes con el equipo médico, no se aplican solas.
- **Límite de plausibilidad**: si con los datos anotados la previsión pasaría de **400 mg/dL** (`PRED_MAX_PLAUSIBLE` en `core/predict.ts`), no se dibuja. En su lugar se avisa de qué revisar
  (raciones de más, dosis sin anotar o con otra hora, factor de sensibilidad o relación raciones/unidades en Ajustes).
- **Límite por abajo**: si el modelo bajara de **40 mg/dL** (`PRED_MIN_PLAUSIBLE`), tampoco se dibuja ni se avisa con esa cifra: se explica que el factor de sensibilidad o la ratio de Ajustes no encajan.
  Si la previsión de hipoglucemia sale solo de Ajustes (sin lecturas posteriores ni ajuste con el sensor), el aviso pasa de «alerta» a «atención» y se aclara que la cifra puede estar exagerada.
- **Hora de la comida**: el modelo usa la hora de la inyección para la insulina y la de «Hora a la que va a comer» para los hidratos, de modo que la espera entre ambas cuenta (esperar baja el pico y adelanta la bajada).
  Si esa hora está vacía se supone que se come justo al inyectar y, en las comidas con dosis e hidratos, la previsión lo indica con un aviso informativo. Los hidratos que se toman antes de inyectar también cuentan para su comida.
- **Hora sugerida para empezar a comer** (`core/meal-wait.ts`, componente `shared/wait-hint.ts`): bajo «Hora a la que va a comer», en el día de hoy y cuando la comida ya tiene hora, glucemia y dosis de rápida pero no hora de comida, se propone una hora con la leyenda
  «De acuerdo a los datos aprendidos, la hora recomendada para empezar a comer es…». Es solo informativa: no cambia dosis ni rellena el campo.
  Se simula la glucemia para cada espera (0, 5, 10… hasta el tope) con el modelo ya ajustado a las curvas del sensor y se elige la que deja la curva prevista más tiempo en rango, penalizando las bajadas más que las subidas; a igualdad, la espera más corta.
  Tiene en cuenta la glucemia y su flecha, la insulina rápida aún activa (y cuánto hace de la última dosis), los hidratos de la comida anterior sin absorber (y cuánto hace de ella) y las raciones de la comida (las anotadas o, si no hay, las previstas en Ajustes).

  - **Reglas de seguridad**: con glucemia por debajo de 90, o con flecha a la baja por debajo de 150, la recomendación es no esperar; por debajo de 70 no se sugiere nada y se remite al protocolo del equipo médico.
  - **Qué aprende**: el ajuste del modelo por franjas del día; la espera máxima que se sugiere, que sale de las esperas que se han anotado (percentil 90, entre 10 y 30 min; 20 min mientras haya menos de 5); y una comparación con vuestro historial
    (subida de la glucemia con espera de 10 min o más frente a menos de 10 min, si hay al menos 6 comidas de cada tipo con curva del sensor).
  - **Cuándo se ofrece**: con el modelo ajustado con al menos 20 comidas con curva del sensor y la previsión evaluada (con suficientes comparaciones y un margen de error no demasiado ancho). Hasta entonces se indica qué falta.

- **Hidratos sin dosis**: si una comida tiene hidratos pero **no hay unidades anotadas** (campo vacío), no se calcula previsión y se pide anotarlas (0 U si de verdad no se puso insulina).
- Es informativo, no es un producto sanitario y no sustituye a la medición ni al equipo médico.

### Corrección con inteligencia artificial (TensorFlow.js, opcional)

- Código: `core/residual-ai.ts` (datos, comprobación y red) y `core/residual-ai.service.ts` (interruptor, entrenamiento y aviso). **Está desactivada por defecto.**
- **Instalación**: `npm install @tensorflow/tfjs-core @tensorflow/tfjs-layers @tensorflow/tfjs-backend-cpu` (y **no** `@tensorflow/tfjs`: éste arrastra `tfjs-data` → `string_decoder` → `safe-buffer`, que necesita el módulo `buffer` de Node y rompe la compilación para el navegador, p. ej. en Netlify).
  Se descarga solo al activar el interruptor (carga diferida), así que no pesa en el arranque de la aplicación.
- **Qué aprende**: el error que aún comete el modelo (con su ajuste por franjas) respecto al sensor del niño, a partir de la hora, la glucemia y flecha iniciales, hidratos, dosis, insulina activa, grasas y la propia previsión.
  Red de 3 capas (12-6-1) entrenada en el dispositivo (CPU); los datos no salen de él. Su efecto se limita a **±40 mg/dL** y es 0 en el ancla.
- **Cuándo se ofrece** (`readiness`): al menos 45 comidas con curva del sensor, 14 días distintos, 450 comparaciones previsto-real, 2 franjas del día con 12 comidas o más, y que el modelo base aún tenga un error medio de 12 mg/dL o más
  (si ya acierta, no hay nada que aprender). Cuando se cumple y está desactivada, aparece un aviso sobre la curva del día y en *Ajustes*; se puede descartar con «Entendido».
- **Cuándo se aplica**: se entrena con las comidas más antiguas y se **valida con el 25 % más reciente**, que no ha visto. Solo se usa si ahí mejora al modelo base un 5 % como mínimo; si no, queda como «no se aplica» y se vuelve a probar al haber más datos.
- **Dónde actúa**: solo en la curva que se enseña en el registro. La evaluación de la previsión, las bandas, el informe y la calculadora **no** la usan (así se siguen midiendo con el modelo base).
- El interruptor se guarda **en este dispositivo y para cada niño** (`localStorage`), no en Firestore.
- Es informativo: no sustituye a la medición ni al equipo médico.

### Alimentos y glucemia (patrones)

- Cálculo en `core/food-patterns.ts`. Para cada comida con alimentos y hora se miran las **4 h siguientes** (sin pasar de la comida siguiente, y sin contar los primeros 30 min)
  y se anota si la glucemia **superó 180** o **bajó de 70** mg/dL. Se usan las mediciones anotadas y, si hay, la serie continua del sensor importada.
- Después se compara cada alimento **con hidratos** (y cada grupo de alimentos) con **el resto de las comidas**. Un alimento solo se señala si aparece **al menos 4 veces, en 3 días distintos**,
  con **3 picos como mínimo**, en la mitad o más de sus comidas, y **de forma claramente peor** que el resto (cota inferior de Wilson al 90 %, para no señalar casualidades).
- **Combinaciones**: las parejas de alimentos con hidratos se señalan si juntos salen peor que cada uno por separado (20 puntos o más) y la diferencia pasa la corrección por comparaciones múltiples.
- **Alimentos sin hidratos anotados** (0 g en el catálogo, 0 raciones, o fuera del catálogo y sin raciones): nunca se señalan como causa. Si coinciden con picos, se avisa de vigilar con qué se combinan y a qué horas se registran los picos.
- **Junto a la previsión de cada comida** (curva del día) se avisa si lleva un alimento o una combinación que ya se ha repetido antes de picos en los 90 días anteriores. **No cambia la curva** ni ninguna dosis.
- No se atribuye a la comida una subida si ya había hiperglucemia antes de comer, ni una bajada si ya había hipoglucemia antes o hubo actividad física cerca.
- Aparece en el botón **«Buscar patrones en los últimos 14 días»** (junto a la curva del día) y en la tarjeta **«Alimentos y glucemia»** de Semana, Mes y Año.
  Con pocos días suele no haber suficientes repeticiones: en el mes y el año se ve más.
- Son **pistas, no causas**: influyen la dosis, la cantidad, la hora, el ejercicio y con qué se combina el alimento. Es informativo y no sustituye al equipo médico.

### Recomendaciones (sección «Consejos»)

- Cálculo en `core/recommendations.ts`. Se abre desde el menú, desde el final del día (*Registro → Día*) o desde *Semana, Mes y Año*. Por defecto muestra el último periodo terminado (el día de hoy, a partir de las 20:00) y, en *Año*, el actual.
- El **aviso** de que no tienen base médica y de que hay que consultar al equipo de endocrinología está siempre visible.
- Se aprende de los **90 días** hasta el final del periodo (en *Año*, del año entero, con un mínimo de 90 días). Primero salen las pautas con algún caso en el periodo; el resto queda en «Otras recomendaciones aprendidas».
- **Qué recomienda**:
  - alimentos **con hidratos** que conviene evitar en una comida concreta, y combinaciones de ellos que van peor que cada alimento por separado (se comparan solo con otras comidas con hidratos);
  - de los alimentos **sin hidratos anotados** solo se avisa, en una tarjeta aparte, de vigilar con qué se combinan, con las horas en las que se registraron los picos;
  - suplemento antes o después de la actividad según la glucemia al empezar (el momento sale de cuándo llegan las bajadas; la **cantidad no se dice nunca**);
  - a qué horas conviene menos actividad, si viene bien moverse después de una comida y si hay más bajadas la noche siguiente;
  - raciones por comida (nunca por debajo de las previstas en *Ajustes*), espera entre la insulina y la comida (solo con 100 mg/dL o más y sin bajar), rebotes tras una bajada y horas en las que se repiten las bajadas o las subidas;
  - temas para llevar a la consulta. **Nunca se recomienda cambiar una dosis de insulina.**
- **Cuándo recomienda algo**: al menos 4 casos en 3 días distintos y 3 picos. Los alimentos, las rutinas, la hora de la actividad y las noches se comparan además con el resto de casos (prueba exacta de Fisher; en las tres primeras, con corrección de Benjamini–Hochberg al 10 % por hacer muchas comparaciones).
  El suplemento, las horas a vigilar y los rebotes se señalan solo por frecuencia.
- **Alimentos**: se valoran en cada comida y en todas juntas (comparando solo con los momentos del día en los que se ha tomado ese alimento). La medición de antes de la comida siguiente cuenta como resultado, y la cena se sigue después de medianoche.
  Con 2 o 3 coincidencias se enseñan aparte, en «Alimentos a vigilar (sin confirmar)», también las combinaciones: pueden ser casualidad y no se recomienda evitarlos. Si no hay ninguna recomendación, la pantalla dice cuántas comidas se han podido valorar.
- **Modelos**: la previsión ajustada a cada persona, con la corrección de TensorFlow si está activa, indica si la glucemia se apartó de lo que ya explican las raciones y la insulina. Si no se apartó, se recomienda revisar la cantidad y no evitar el alimento.
- Los avisos sobre empezar la actividad por debajo de 90 mg/dL o por encima de 270 (cetonas) son referencias generales de las [guías pediátricas de ejercicio EASD/ISPAD de 2020](https://pmc.ncbi.nlm.nih.gov/articles/PMC7702152), no algo aprendido.
- Son coincidencias, no causas: también influyen la dosis, el estrés, la enfermedad o lo que no se ha anotado.

### Previsión medida y bandas de incertidumbre

- Cálculo en `core/predictor-eval.ts`. Para cada comida con curva prevista se compara lo previsto con lo que midió el sensor continuo a los **30, 60… 300 min** (si ese día no hay serie, con las
  mediciones anotadas a ±10 min). La previsión de cada día se recalcula **con los ajustes actuales** y con lo que se anotó de hidratos y dosis (incluidas correcciones posteriores).
- Se muestra en **Registro → Informe → Previsión**: error medio, diferencia media (real − previsto), % de casos a menos de 30 mg/dL y cuánto mejora a suponer que «la glucemia sigue igual»,
  a 1, 2 y 3 h, por comida y por franja horaria. Con menos de 6 comparaciones en una celda se avisa de que hay pocos datos.
- **Banda de incertidumbre**: con los errores pasados (últimos 180 días) se calcula, para cada instante tras la comida, dónde cayó el **80 %** de los casos (cuantiles 10–90 % de real − previsto).
  Se dibuja como franja alrededor de la curva prevista en la gráfica del día. Hacen falta **20 comparaciones a las 2 h**; mientras no las haya se avisa y no se dibuja nada.
  Si a las 2 h la franja mide más de **120 mg/dL** (`BAND_WIDE`) se avisa de que la previsión es poco informativa. Una comprobación hacia delante (la banda de cada día se calcula solo con días anteriores)
  indica qué fracción de lo real cayó dentro; lo ideal es cerca del 80 %.
- Es solo **observación**: no cambia la previsión, la calculadora ni las dosis. La banda es la misma anchura para todas las comidas (depende del instante, no de la comida).

### Informe para la consulta

- **Registro → Informe**, con periodos de 7, 14, 30 y 90 días que terminan en el **último día con lecturas del sensor**. Usa solo la serie continua del CSV; las mediciones manuales no se mezclan.
- Muestra: lecturas y cobertura de datos, glucosa media, **GMI** (3,31 + 0,02392 × media en mg/dL), desviación típica, **CV**, tiempo en cada tramo (&lt;54, 54–69, 70–180, 181–250, &gt;250) frente a los
  objetivos del consenso internacional (70–180 &gt; 70 %, &lt;70 &lt; 4 %, &lt;54 &lt; 1 %, &gt;180 &lt; 25 %, &gt;250 &lt; 5 %, CV ≤ 36 %), hipoglucemias (episodios de ≥ 15 min por debajo de 70, por franja del día),
  el **perfil ambulatorio (AGP)** en tramos de 30 min (mediana, 25–75 % y 5–95 %) y, con más de 7 días, una tabla por semanas.
- Se avisa si hay menos del 70 % de datos del periodo o menos de 14 días. Los objetivos son generales: los de cada niño los marca su equipo médico.
- **Imprimir / guardar PDF** usa la impresión del navegador y saca los tres apartados con el nombre del niño y la fecha, sin menús.
- El informe usa los últimos 180 días ya cargados (una vez por sesión, como la calibración): tras importar un CSV se refresca solo; si se corrige otra cosa, pulsa «Actualizar datos».

### Noche y ayunas

- Cálculo en `core/overnight.ts`. Una **noche valorada** es la ventana de 00:00 a 06:00 (o hasta la primera comida, dosis rápida o ración extra del día) **sin comida ni insulina rápida activa**:
  se descuenta lo que pudiera quedar de la cena (hidratos con grasa: 4 h) y de la última rápida de la tarde anterior (duración de acción de *Ajustes*). Hacen falta **3 h limpias**, el **70 %** de lecturas y
  registro de la tarde anterior y del propio día; si no, la noche aparece en «Noches no valoradas» con el motivo.
- Por noche: valor al inicio y al final (medianas de 3 lecturas), mínimo, máximo y si hubo hipoglucemia. **Ayunas**: valor justo antes de la primera comida o dosis de la mañana, con ≥ 3 h sin comer.
- Solo se habla de **patrón** con al menos **5 noches**: subida o bajada de ≥ 30 mg/dL en el 60 % o más de las noches, o hipoglucemias nocturnas en ≥ 2 noches (o ≥ 15 %). Una bajada de 54 mg/dL se avisa siempre.
- Son **observaciones para comentar con el equipo médico**: la aplicación no sugiere cambiar ninguna dosis (ni de lenta ni de rápida).

### Relación unidades/ración observada (Ajustes)

- Cálculo en `core/ratio-observed.ts`. Con lo anotado en los **últimos 30 días** se divide, en cada comida de rápida con unidades y raciones, unidades ÷ raciones y se toma la **mediana por comida**
  (y el total: unidades ÷ raciones de todas las comidas). Se cuentan solo raciones con hidratos (el brócoli y similares no suman) y se necesitan **5 comidas** por fila.
- Se dejan fuera las comidas con **glucemia previa por encima de 180 mg/dL**, porque la dosis puede incluir una corrección y la relación saldría inflada; la pantalla dice cuántas se descartaron.
- Es **solo informativo**: no cambia «Unidades de rápida por ración» ni la calculadora ni la previsión. Esa relación la fija el equipo médico y se escribe a mano en Ajustes.
- Ya **no se muestra** la «regla de 500»: con dosis diarias pequeñas se aleja mucho de la pauta real.
- Importante: la relación de Ajustes también la usa el modelo predictivo para convertir hidratos en subida de glucosa. Si no se parece a lo que realmente se pone, la curva prevista saldrá exagerada o escasa.

### Calculadora: pestaña «Regla del 50»

- Tercera pestaña de la calculadora (junto a *Comida* y *Corrección por hiperglucemia*). Calcula **raciones por unidad = 50 ÷ dosis diaria total** con la insulina diaria de rápida y de lenta de *Ajustes*
  (con raciones de 10 g; si cambian los gramos por ración, usa 500 ÷ dosis ÷ gramos). Función `ruleOf50` en `core/dose.ts`.
- Usa los mismos ingredientes de la pestaña *Comida* y da la dosis al momento, **al lado de la que sale con la relación de Ajustes**. Si ambas difieren más de un 25 %, avisa.
- Ajustes no cambia: «Unidades de rápida por ración» sigue siendo la relación que usan la pestaña *Comida* y el modelo predictivo.
- Es una **estimación general para comparar**: con dosis diarias pequeñas se aleja mucho de la pauta real. Por eso esta pestaña **no pasa el resultado al registro**. La dosis la decide la familia con su equipo médico.

## Aviso

Los valores de hidratos precargados son orientativos y editables; contrastadlos con la tabla de vuestro equipo de endocrinología. La app es una ayuda, no sustituye su criterio.
