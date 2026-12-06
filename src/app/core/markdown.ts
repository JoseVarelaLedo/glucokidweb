/**
 * Markdown → HTML seguro para la sección de documentación.
 *  - `marked` interpreta el Markdown (con enlaces automáticos de URLs y correos).
 *  - Después se enlazan los números de teléfono (tel:).
 *  - `DOMPurify` limpia el resultado: sin scripts, sin imágenes (no se cargan recursos de terceros),
 *    y solo enlaces http(s), mailto y tel.
 */

type Purify = typeof import('dompurify').default;
let purifyPromise: Promise<Purify> | undefined;

function getPurify(): Promise<Purify> {
  purifyPromise ??= import('dompurify').then((modulo) => {
    const purificador = modulo.default;
    purificador.addHook('afterSanitizeAttributes', (node) => {
      if (node.tagName === 'A') {
        const href = node.getAttribute('href') ?? '';
        if (/^https?:/i.test(href)) {
          node.setAttribute('target', '_blank');
          node.setAttribute('rel', 'noopener noreferrer');
        }
      }
    });
    return purificador;
  });
  return purifyPromise;
}

/**
 * Teléfonos: 9 dígitos españoles (6-9xx xxx xxx, con espacios, puntos o guiones), internacionales con «+»
 * y los de emergencias 112 / 061 cuando van tras «al» («llama al 112»).
 */
const PHONE_RE = /(\+\d{1,3}[\s.-]?\d(?:[\s.-]?\d){7,11})|(?<![\d+])([6-9]\d{2}[\s.-]?\d{3}[\s.-]?\d{3}|[6-9]\d[\s.-]?\d{3}[\s.-]?\d{2}[\s.-]?\d{2})(?![\d])|(?<=\b[Aa]l )(112|061)\b/g;

function linkifyPhones(root: HTMLElement): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const targets: Text[] = [];
  for (let nodo = walker.nextNode(); nodo; nodo = walker.nextNode()) {
    const elemento = (nodo as Text).parentElement;
    if (!elemento || elemento.closest('a, code, pre')) continue;
    PHONE_RE.lastIndex = 0;
    if (PHONE_RE.test((nodo as Text).data)) targets.push(nodo as Text);
  }
  for (const nodoTexto of targets) {
    const frag = document.createDocumentFragment();
    const text = nodoTexto.data;
    let last = 0;
    PHONE_RE.lastIndex = 0;
    for (let coincidencia = PHONE_RE.exec(text); coincidencia; coincidencia = PHONE_RE.exec(text)) {
      if (coincidencia.index > last) frag.append(text.slice(last, coincidencia.index));
      const enlace = document.createElement('a');
      enlace.href = 'tel:' + coincidencia[0].replace(/[^\d+]/g, '');
      enlace.textContent = coincidencia[0];
      frag.append(enlace);
      last = coincidencia.index + coincidencia[0].length;
    }
    if (last < text.length) frag.append(text.slice(last));
    nodoTexto.replaceWith(frag);
  }
}

export async function renderMarkdown(textoMarkdown: string): Promise<string> {
  const [{ marked }, purify] = await Promise.all([import('marked'), getPurify()]);
  const raw = marked.parse(textoMarkdown, { gfm: true, breaks: true, async: false }) as string;
  const plantilla = document.createElement('template');
  plantilla.innerHTML = raw;
  linkifyPhones(plantilla.content as unknown as HTMLElement);
  return purify.sanitize(plantilla.innerHTML, {
    FORBID_TAGS: ['img', 'style', 'form', 'input', 'button', 'iframe', 'object', 'embed', 'svg', 'math'],
    ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|tel:|#|\/)/i,
    ADD_ATTR: ['target'],
  });
}

/** Primer título «# …» del documento (para proponer el nombre al subir un fichero). */
export function firstHeading(textoMarkdown: string): string {
  const coincidencia = /^\s{0,3}#{1,3}\s+(.+?)\s*#*\s*$/m.exec(textoMarkdown);
  return coincidencia ? coincidencia[1].replace(/[*_`]/g, '').trim() : '';
}
