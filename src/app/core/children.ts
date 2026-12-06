/**
 * Niños (espacios de datos) a los que accede una cuenta.
 *  - Una cuenta con `dataUid` y/o `dataUids` es un cuidador: accede a esos niños (el primero es el predeterminado).
 *  - Una cuenta sin ninguno de los dos es, ella misma, un niño: accede a su propio espacio.
 */
export function childrenOf(perfil: { uid: string; dataUid?: string; dataUids?: readonly string[] } | null | undefined): string[] {
  if (!perfil) return ['local'];
  const list = [...(perfil.dataUid ? [perfil.dataUid] : []), ...(perfil.dataUids ?? [])].filter((identificador) => typeof identificador === 'string' && identificador !== '');
  const unicos = [...new Set(list)];
  return unicos.length ? unicos : [perfil.uid];
}

/** ¿Es una cuenta de cuidador (comparte datos de otros) y no un niño con datos propios? */
export const isCaregiver = (perfil: { dataUid?: string; dataUids?: readonly string[] }): boolean => !!perfil.dataUid || !!perfil.dataUids?.length;
