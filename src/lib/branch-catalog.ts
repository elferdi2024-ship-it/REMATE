// filepath: src/lib/branch-catalog.ts
import { doc, getDoc, setDoc, deleteDoc } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { SUCURSALES } from "@/lib/sucursales";
import { CATEGORIAS, type Producto } from "@/types";
import categoriaMapping from "@/lib/categoria_mapping.json";
import { normalizeProductCategory } from "@/lib/category-normalizer";
import {
  EXCLUSIVE_APP_PACKS,
  enrichProductoWithExclusivePack,
  getExclusivePackByProduct,
} from "@/lib/constants/exclusive-packs";

const catMap: Record<string, string> =
  ((categoriaMapping as unknown as { mapping?: Record<string, string> }).mapping ||
    (categoriaMapping as unknown as Record<string, string>));

const VALID_CATEGORIAS = new Set<string>(CATEGORIAS);
const BRANCH_SUMMARY_DOC_ID = "_resumen";

export type CatalogItemsMap = Record<string, Producto>;

export interface BranchCatalogSummary {
  sucursalId: string;
  hasCustomCatalog: boolean;
  totalCount: number;
  activeCount: number;
  hiddenCount: number;
  updatedAt?: string;
}

export interface LoadedCatalogResult {
  productos: Producto[];
  source: "branch" | "global" | "json";
  isManualCatalog?: boolean;
}

function normalizeCatalogItem(item: unknown, fallbackKey?: string): Producto | null {
  if (!item || typeof item !== "object") return null;
  const raw = item as Record<string, unknown>;
  const codigo = String(raw.codigo ?? fallbackKey ?? "").trim();
  const nombre = String(raw.nombre ?? "").trim();
  const precio = typeof raw.precio === "number" ? raw.precio : Number(raw.precio);
  if (!codigo || !nombre || !Number.isFinite(precio)) return null;

  return {
    ...(raw as unknown as Producto),
    codigo,
    nombre,
    precio,
    categoria: String(raw.categoria || "OTROS"),
  };
}

function isValidCatalogItem(item: unknown): item is Producto {
  return normalizeCatalogItem(item) !== null;
}

/**
 * Normaliza la categoría del producto respetando categorías válidas ya asignadas manualmente.
 */
export function resolveProductCategory(
  producto: Producto,
  respectExistingValidCategory: boolean
): Producto {
  const currentCat = String(producto.categoria || "").trim().toUpperCase();
  if (respectExistingValidCategory && VALID_CATEGORIAS.has(currentCat) && currentCat !== "OTROS") {
    return { ...producto, categoria: currentCat };
  }

  const barcode = String(producto.codigo || "").trim();
  if (catMap[barcode]) {
    return { ...producto, categoria: catMap[barcode].trim().toUpperCase() };
  }

  const normalized = normalizeProductCategory(producto);
  return { ...producto, categoria: normalized };
}

/**
 * Carga el catálogo base maestro como mapa { [codigo]: Producto }.
 * Prioriza Firestore `catalogo_activo/productos` y hace fallback a `/productos.json`.
 */
export async function loadBaseCatalogMap(): Promise<{
  items: CatalogItemsMap;
  source: "global" | "json";
}> {
  if (db) {
    try {
      const snap = await getDoc(doc(db, "catalogo_activo", "productos"));
      if (snap.exists()) {
        const rawItems = (snap.data().items || {}) as Record<string, unknown>;
        const clean: CatalogItemsMap = {};
        for (const [key, val] of Object.entries(rawItems)) {
          const normalized = normalizeCatalogItem(val, key);
          if (normalized) {
            clean[normalized.codigo] = enrichProductoWithExclusivePack(
              resolveProductCategory(normalized, true)
            );
          }
        }
        if (Object.keys(clean).length > 0) {
          return { items: clean, source: "global" };
        }
      }
    } catch (err) {
      console.warn("⚠️ Error leyendo catalogo_activo/productos:", err);
    }
  }

  const res = await fetch("/productos.json");
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: no se pudo cargar /productos.json`);
  }
  const arr = (await res.json()) as Producto[];
  const clean: CatalogItemsMap = {};
  for (const item of arr) {
    if (isValidCatalogItem(item)) {
      const code = item.codigo.trim();
      clean[code] = enrichProductoWithExclusivePack(
        resolveProductCategory({ ...item, codigo: code }, false)
      );
    }
  }
  return { items: clean, source: "json" };
}

/**
 * Carga el catálogo activo para una sucursal específica (para la tienda pública).
 * Si la sucursal tiene catálogo propio en `sucursales_catalogos/{sucursalId}`, lo usa;
 * si no existe todavía, usa el catálogo global / local JSON como fallback.
 */
export async function loadBranchCatalog(
  sucursalId: string | null
): Promise<LoadedCatalogResult> {
  if (sucursalId && db) {
    try {
      const branchSnap = await getDoc(doc(db, "sucursales_catalogos", sucursalId));
      if (branchSnap.exists()) {
        const branchData = branchSnap.data();
        const rawItems = (branchData.items || {}) as Record<string, unknown>;
        const rawEntries = Object.values(rawItems);

        if (rawEntries.length > 0 || branchData.strictEmpty === true) {
          const isManual =
            Boolean(branchData.isManualCatalog) ||
            branchData.source === "manual_import" ||
            branchData.strictEmpty === true;

          const branchItems = Object.entries(rawItems)
            .map(([key, val]) => normalizeCatalogItem(val, key))
            .filter((item): item is Producto => item !== null);

          if (branchItems.length === 0 && branchData.strictEmpty === true) {
            return { productos: [], source: "branch", isManualCatalog: isManual };
          }

          // Recordar qué packs exclusivos existen en la sucursal (incl. si fueron ocultados manualmente)
          const branchPackIds = new Set<string>();
          for (const item of branchItems) {
            const pack = getExclusivePackByProduct(item);
            if (pack) branchPackIds.add(pack.id);
          }

          const activeItems = branchItems
            .filter((item) => !item.deshabilitado)
            .map((item) =>
              enrichProductoWithExclusivePack(resolveProductCategory(item, true))
            );

          // Solo inyectar packs exclusivos del global cuando el catálogo proviene de clonado base o legado,
          // respetando listados cargados manualmente por el administrador.
          const allowGlobalPackMerge = !isManual;

          const missingExclusivePacks = allowGlobalPackMerge
            ? EXCLUSIVE_APP_PACKS.filter((pack) => !branchPackIds.has(pack.id))
            : [];

          if (missingExclusivePacks.length > 0) {
            try {
              const globalSnap = await getDoc(doc(db, "catalogo_activo", "productos"));
              if (globalSnap.exists()) {
                const globalRaw = (globalSnap.data().items || {}) as Record<string, unknown>;
                const missingIds = new Set(missingExclusivePacks.map((p) => p.id));
                for (const [key, val] of Object.entries(globalRaw)) {
                  const normalized = normalizeCatalogItem(val, key);
                  if (!normalized || normalized.deshabilitado) continue;
                  const pack = getExclusivePackByProduct(normalized);
                  if (pack && missingIds.has(pack.id)) {
                    activeItems.unshift(
                      enrichProductoWithExclusivePack(resolveProductCategory(normalized, true))
                    );
                    missingIds.delete(pack.id);
                  }
                }
              }
            } catch (mergeErr) {
              console.warn("⚠️ No se pudieron sincronizar packs exclusivos desde catálogo global:", mergeErr);
            }
          }

          if (activeItems.length > 0 || branchData.strictEmpty === true) {
            return { productos: activeItems, source: "branch", isManualCatalog: isManual };
          }
        }
      }
    } catch (err) {
      console.error("❌ Error cargando catálogo de sucursal:", err);
    }
  }

  const { items, source } = await loadBaseCatalogMap();
  const activeItems = Object.values(items).filter((item) => !item.deshabilitado);
  return { productos: activeItems, source };
}

/**
 * Lee el mapa completo de una sucursal (incluyendo productos deshabilitados) para edición en Admin.
 */
export async function loadBranchCatalogForAdmin(sucursalId: string): Promise<{
  hasCustomCatalog: boolean;
  items: CatalogItemsMap;
  updatedAt?: string;
  strictEmpty?: boolean;
  isManualCatalog?: boolean;
}> {
  if (!db) {
    return { hasCustomCatalog: false, items: {} };
  }
  const snap = await getDoc(doc(db, "sucursales_catalogos", sucursalId));
  if (!snap.exists()) {
    return { hasCustomCatalog: false, items: {} };
  }
  const data = snap.data();
  const rawItems = (data.items || {}) as Record<string, unknown>;
  const clean: CatalogItemsMap = {};
  for (const [key, val] of Object.entries(rawItems)) {
    const normalized = normalizeCatalogItem(val, key);
    if (normalized) {
      clean[normalized.codigo] = normalized;
    }
  }
  return {
    hasCustomCatalog: true,
    items: clean,
    updatedAt: data.updatedAt || data.clonedAt,
    strictEmpty: Boolean(data.strictEmpty),
    isManualCatalog:
      Boolean(data.isManualCatalog) ||
      data.source === "manual_import" ||
      Boolean(data.strictEmpty),
  };
}

function computeSummaryFromMap(
  sucursalId: string,
  items: Record<string, unknown>,
  updatedAt?: string
): BranchCatalogSummary {
  const vals = Object.entries(items)
    .map(([key, val]) => normalizeCatalogItem(val, key))
    .filter((item): item is Producto => item !== null);
  const activeCount = vals.filter((p) => !p.deshabilitado && p.precio > 0).length;
  return {
    sucursalId,
    hasCustomCatalog: true,
    totalCount: vals.length,
    activeCount,
    hiddenCount: vals.length - activeCount,
    ...(updatedAt ? { updatedAt } : {}),
  };
}

async function syncBranchSummaryDoc(
  sucursalId: string,
  summary: BranchCatalogSummary,
  baseCounts?: { baseActiveCount: number; baseTotalCount: number }
): Promise<void> {
  if (!db) return;
  try {
    await setDoc(
      doc(db, "sucursales_catalogos", BRANCH_SUMMARY_DOC_ID),
      {
        branches: { [sucursalId]: summary },
        ...(baseCounts
          ? {
              baseActiveCount: baseCounts.baseActiveCount,
              baseTotalCount: baseCounts.baseTotalCount,
            }
          : {}),
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );
  } catch (err) {
    console.warn("No se pudo actualizar resumen de sucursales:", err);
  }
}

/**
 * Guarda el catálogo independiente de una sucursal en Firestore.
 */
export async function saveBranchCatalog(
  sucursalId: string,
  items: CatalogItemsMap,
  extra?: { strictEmpty?: boolean; source?: string; isManualCatalog?: boolean }
): Promise<void> {
  if (!db) throw new Error("Firestore no inicializado");

  // Sanitizar valores undefined (Firestore no acepta undefined en objetos)
  const sanitized: Record<string, Record<string, unknown>> = {};
  let activeProductos = 0;
  for (const [codigo, prod] of Object.entries(items)) {
    const cleanPrice = Number(prod.precio) || 0;
    const isDisabled = Boolean(prod.deshabilitado);
    if (!isDisabled && cleanPrice > 0) activeProductos++;

    const entry: Record<string, unknown> = {
      codigo: prod.codigo,
      nombre: prod.nombre,
      precio: cleanPrice,
      categoria: prod.categoria || "OTROS",
    };
    if (prod.imagen) entry.imagen = prod.imagen;
    if (prod.marca) entry.marca = prod.marca;
    if (prod.contenido) entry.contenido = prod.contenido;
    if (prod.deshabilitado !== undefined) entry.deshabilitado = isDisabled;
    if (prod.destacado !== undefined) entry.destacado = Boolean(prod.destacado);
    if (prod.exclusivoApp !== undefined) entry.exclusivoApp = Boolean(prod.exclusivoApp);
    if (prod.precioAnterior !== undefined && Number.isFinite(Number(prod.precioAnterior))) {
      entry.precioAnterior = Number(prod.precioAnterior);
    }
    if (prod.escalaPrecios && prod.escalaPrecios.length > 0) {
      entry.escalaPrecios = prod.escalaPrecios.map((tier) => ({
        minCantidad: Number(tier.minCantidad) || 0,
        precioUnitario: Number(tier.precioUnitario) || 0,
        ...(tier.etiqueta ? { etiqueta: tier.etiqueta } : {}),
      }));
    }
    sanitized[codigo] = entry;
  }

  const totalProductos = Object.keys(sanitized).length;
  const updatedAt = new Date().toISOString();
  const resolvedStrictEmpty = extra?.strictEmpty ?? totalProductos === 0;
  const resolvedIsManual =
    extra?.isManualCatalog ??
    (extra?.source === "manual_import" ||
      extra?.source === "xlsx_upload" ||
      extra?.source === "manual_product" ||
      resolvedStrictEmpty);
  await setDoc(doc(db, "sucursales_catalogos", sucursalId), {
    items: sanitized,
    totalProductos,
    activeProductos,
    updatedAt,
    strictEmpty: resolvedStrictEmpty,
    isManualCatalog: resolvedIsManual,
    ...(extra?.source ? { source: extra.source } : {}),
  });

  await syncBranchSummaryDoc(sucursalId, {
    sucursalId,
    hasCustomCatalog: true,
    totalCount: totalProductos,
    activeCount: activeProductos,
    hiddenCount: Math.max(0, totalProductos - activeProductos),
    updatedAt,
  });
}

/**
 * Actualiza los conteos del catálogo base maestro dentro de `sucursales_catalogos/_resumen`.
 */
export async function syncGlobalBaseSummary(
  baseActiveCount: number,
  baseTotalCount: number
): Promise<void> {
  if (!db) return;
  try {
    await setDoc(
      doc(db, "sucursales_catalogos", BRANCH_SUMMARY_DOC_ID),
      {
        baseActiveCount,
        baseTotalCount,
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );
  } catch (err) {
    console.warn("No se pudo actualizar conteo base en _resumen:", err);
  }
}

/**
 * Elimina el catálogo personalizado de una sucursal para volver al fallback global.
 */
export async function resetBranchCatalogToGlobal(sucursalId: string): Promise<void> {
  if (!db) throw new Error("Firestore no inicializado");
  await deleteDoc(doc(db, "sucursales_catalogos", sucursalId));
  await syncBranchSummaryDoc(sucursalId, {
    sucursalId,
    hasCustomCatalog: false,
    totalCount: 0,
    activeCount: 0,
    hiddenCount: 0,
    updatedAt: new Date().toISOString(),
  });
}

/**
 * Obtiene resumen del estado de los catálogos de las 6 sucursales + el catálogo base.
 * Usa `sucursales_catalogos/_resumen` para evitar descargar todos los catálogos completos en cada visita.
 */
export async function getAllBranchesCatalogSummary(options?: {
  syncSummaryForAdmin?: boolean;
}): Promise<{
  baseActiveCount: number;
  baseTotalCount: number;
  branches: Record<string, BranchCatalogSummary>;
}> {
  let cachedSummaryMap: Record<string, BranchCatalogSummary> = {};
  let baseActiveCount = 0;
  let baseTotalCount = 0;
  let hasBaseCountsFromMeta = false;

  if (db) {
    try {
      const metaSnap = await getDoc(doc(db, "sucursales_catalogos", BRANCH_SUMMARY_DOC_ID));
      if (metaSnap.exists()) {
        const metaData = metaSnap.data() as {
          branches?: Record<string, BranchCatalogSummary>;
          baseActiveCount?: number;
          baseTotalCount?: number;
        };
        if (metaData.branches && typeof metaData.branches === "object") {
          cachedSummaryMap = metaData.branches;
        }
        if (
          typeof metaData.baseActiveCount === "number" &&
          typeof metaData.baseTotalCount === "number" &&
          metaData.baseTotalCount > 0
        ) {
          baseActiveCount = metaData.baseActiveCount;
          baseTotalCount = metaData.baseTotalCount;
          hasBaseCountsFromMeta = true;
        }
      }
    } catch (err) {
      console.warn("No se pudo leer _resumen de sucursales:", err);
    }
  }

  const branches: Record<string, BranchCatalogSummary> = {};

  for (const s of SUCURSALES) {
    const cached = cachedSummaryMap[s.id];
    if (cached && cached.hasCustomCatalog) {
      branches[s.id] = cached;
    }
  }

  // Solo consultar documentos individuales que aún no figuren en _resumen
  const toCheckDocs = SUCURSALES.filter((s) => !cachedSummaryMap[s.id]);
  const discoveredCustom: Record<string, BranchCatalogSummary> = {};

  if (db && toCheckDocs.length > 0) {
    await Promise.all(
      toCheckDocs.map(async (s) => {
        try {
          const snap = await getDoc(doc(db, "sucursales_catalogos", s.id));
          if (snap.exists()) {
            const data = snap.data();
            const updatedAt = data.updatedAt || data.clonedAt;
            const summary =
              typeof data.totalProductos === "number" && typeof data.activeProductos === "number"
                ? {
                    sucursalId: s.id,
                    hasCustomCatalog: true,
                    totalCount: data.totalProductos,
                    activeCount: data.activeProductos,
                    hiddenCount: Math.max(0, data.totalProductos - data.activeProductos),
                    ...(updatedAt ? { updatedAt } : {}),
                  }
                : computeSummaryFromMap(
                    s.id,
                    (data.items || {}) as Record<string, unknown>,
                    updatedAt
                  );
            branches[s.id] = summary;
            discoveredCustom[s.id] = summary;
          }
        } catch (err) {
          console.warn(`Error leyendo resumen sucursal ${s.id}:`, err);
        }
      })
    );
  }

  const needsBaseCounts = SUCURSALES.some((s) => !branches[s.id]?.hasCustomCatalog);
  if (needsBaseCounts && !hasBaseCountsFromMeta) {
    try {
      const { items } = await loadBaseCatalogMap();
      const vals = Object.values(items);
      baseTotalCount = vals.length;
      baseActiveCount = vals.filter((p) => !p.deshabilitado && p.precio > 0).length;
    } catch (err) {
      console.warn("No se pudo obtener conteo base:", err);
    }
  }

  for (const s of SUCURSALES) {
    if (!branches[s.id]) {
      branches[s.id] = {
        sucursalId: s.id,
        hasCustomCatalog: false,
        totalCount: baseTotalCount,
        activeCount: baseActiveCount,
        hiddenCount: Math.max(0, baseTotalCount - baseActiveCount),
      };
    }
  }

  if (db && options?.syncSummaryForAdmin && (Object.keys(discoveredCustom).length > 0 || (baseTotalCount > 0 && !hasBaseCountsFromMeta))) {
    setDoc(
      doc(db, "sucursales_catalogos", BRANCH_SUMMARY_DOC_ID),
      {
        ...(Object.keys(discoveredCustom).length > 0 ? { branches: discoveredCustom } : {}),
        ...(baseTotalCount > 0 ? { baseActiveCount, baseTotalCount } : {}),
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    ).catch(() => {});
  }

  return { baseActiveCount, baseTotalCount, branches };
}

/**
 * Inicializa todas las sucursales con una copia independiente del catálogo base existente.
 * Si `overwriteExisting` es false, solo crea catálogo en sucursales que aún no tienen uno propio.
 */
export async function initAllBranchesFromBase(
  overwriteExisting: boolean = false
): Promise<{ initialized: string[]; skipped: string[]; totalProducts: number }> {
  if (!db) throw new Error("Firestore no inicializado");

  const { items: baseItems } = await loadBaseCatalogMap();
  const baseVals = Object.values(baseItems);
  const totalProducts = baseVals.length;
  const baseActiveCount = baseVals.filter((p) => !p.deshabilitado && p.precio > 0).length;
  if (totalProducts === 0) {
    throw new Error("El catálogo base está vacío; no hay productos para clonar.");
  }

  const initialized: string[] = [];
  const skipped: string[] = [];

  for (const s of SUCURSALES) {
    if (!overwriteExisting) {
      const snap = await getDoc(doc(db, "sucursales_catalogos", s.id));
      if (snap.exists()) {
        skipped.push(s.id);
        continue;
      }
    }
    const cloned: CatalogItemsMap = JSON.parse(JSON.stringify(baseItems));
    await saveBranchCatalog(s.id, cloned, {
      strictEmpty: false,
      source: "base_clone",
    });
    initialized.push(s.id);
  }

  await setDoc(
    doc(db, "sucursales_catalogos", BRANCH_SUMMARY_DOC_ID),
    { baseActiveCount, baseTotalCount: totalProducts, updatedAt: new Date().toISOString() },
    { merge: true }
  ).catch(() => {});

  return { initialized, skipped, totalProducts };
}
