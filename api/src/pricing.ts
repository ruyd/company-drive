import prices from './prices.json';

// Turns bytes stored and operations counted into dollars, from the provider's prices in prices.json.
// Pure functions, so the web app and tests can reuse them.

export { prices };

export type Provider = (typeof prices)['r2'];
export type Usage = { storedBytes: number; classA: number; classB: number };

const round2 = (n: number) => Math.round(n * 100) / 100;

export function providerPrices(key: string | undefined): Provider & { key: string } {
  const k = key && key in prices && key !== '_about' && key !== 'checked' ? key : 'r2';
  return { key: k, ...(prices as unknown as Record<string, Provider>)[k] };
}

export function storageMonth(r: Provider, u: Usage) {
  const gb = u.storedBytes / r.gb_bytes;
  const billableGb = Math.max(0, gb - r.free_storage_gb_month);
  const billableA = Math.max(0, u.classA - r.free_class_a);
  const billableB = Math.max(0, u.classB - r.free_class_b);
  const storage = billableGb * r.storage_per_gb_month;
  const ops = (billableA / 1e6) * r.class_a_per_million + (billableB / 1e6) * r.class_b_per_million;
  return {
    storedGb: Math.round(gb * 1000) / 1000,
    freeGb: r.free_storage_gb_month,
    freeLeftGb: Math.max(0, Math.round((r.free_storage_gb_month - gb) * 1000) / 1000),
    usedOfFreePct: Math.min(100, Math.round((gb / r.free_storage_gb_month) * 1000) / 10),
    classA: u.classA,
    classB: u.classB,
    freeClassA: r.free_class_a,
    freeClassB: r.free_class_b,
    storageUsd: round2(storage),
    operationsUsd: round2(ops),
    totalUsd: round2(storage + ops),
    // what each extra 100 GB would add once past the free tier
    per100GbUsd: round2(100 * r.storage_per_gb_month),
  };
}
