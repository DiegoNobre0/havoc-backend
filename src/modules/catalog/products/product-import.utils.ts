const FLAVOR_WORDS = new Set([
  'abacaxi',
  'alpine',
  'avela',
  'banana',
  'baunilha',
  'beijinho',
  'chocolate',
  'chocobear',
  'chocotine',
  'chocotino',
  'coco',
  'cookies',
  'cream',
  'caramelo',
  'doce',
  'frutas',
  'laranja',
  'leite',
  'limao',
  'limonada',
  'maca',
  'manga',
  'maracuja',
  'melancia',
  'milk',
  'morango',
  'neutro',
  'pessego',
  'pistache',
  'uva',
  'vermelhas',
  'vitamiina',
]);

export function normalizeImportText(value: string) {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9%]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function productImportFamilyKey(name: string) {
  const tokens = normalizeImportText(name)
    .split(' ')
    .filter(
      (token) =>
        !FLAVOR_WORDS.has(token) &&
        !/^(?:and|com|da|de|do|e)$/.test(token) &&
        !/^(?:sabor|pote|pouch|refil)$/.test(token) &&
        !/^\d+(?:g|gr|kg|ml|caps|capsulas|tabletes|unid)?$/.test(token),
    );
  return tokens.join(' ') || normalizeImportText(name);
}

const BRAND_ALIASES: Array<{ match: RegExp; canonical: string; nameAliases: string[] }> = [
  {
    match: /^(?:integral\s*medica|integralmedica)/i,
    canonical: 'Integralmédica',
    nameAliases: ['integralmedica', 'integral medica'],
  },
  {
    match: /^max\s*titanium/i,
    canonical: 'Max Titanium',
    nameAliases: ['max titanium', 'mass titanium'],
  },
  {
    match: /^black\s*skull/i,
    canonical: 'Black Skull',
    nameAliases: ['black skull', 'blackskull'],
  },
  { match: /^adaptogen/i, canonical: 'Adaptogen', nameAliases: ['adaptogen'] },
  { match: /^atlhetica/i, canonical: 'Atlhetica Nutrition', nameAliases: ['atlhetica'] },
  { match: /^vitafor/i, canonical: 'Vitafor', nameAliases: ['vitafor'] },
  { match: /^nutrata/i, canonical: 'Nutrata', nameAliases: ['nutrata'] },
  { match: /^naturovos/i, canonical: 'Naturovos', nameAliases: ['naturovos'] },
  { match: /^under\s*labz/i, canonical: 'Under Labz', nameAliases: ['under labz', 'under'] },
  { match: /^dux/i, canonical: 'Dux Nutrition', nameAliases: ['dux'] },
  { match: /^probiotica/i, canonical: 'Probiótica', nameAliases: ['probiotica'] },
  { match: /^universal/i, canonical: 'Universal', nameAliases: ['universal'] },
  { match: /^darkness/i, canonical: 'Darkness', nameAliases: ['darkness'] },
  { match: /^(?:ftw|fitoway)/i, canonical: 'FTW', nameAliases: ['ftw', 'fitoway'] },
  { match: /^growth/i, canonical: 'Growth', nameAliases: ['growth'] },
  { match: /^optimum/i, canonical: 'Optimum Nutrition', nameAliases: ['optimum'] },
  { match: /^soldiers/i, canonical: 'Soldiers Nutrition', nameAliases: ['soldiers'] },
  { match: /^3vs/i, canonical: '3VS', nameAliases: ['3vs'] },
  { match: /^body\s*action/i, canonical: 'Bodyaction', nameAliases: ['bodyaction', 'body action'] },
  { match: /^iridium/i, canonical: 'Iridium Labs', nameAliases: ['iridium'] },
  { match: /^essential/i, canonical: 'Essential Nutrition', nameAliases: ['essential'] },
  {
    match: /^power\s*1?\s*one/i,
    canonical: 'Power1One',
    nameAliases: ['power one', 'power1one', 'powerone'],
  },
  { match: /^dr\.?\s*peanut/i, canonical: 'Dr. Peanut', nameAliases: ['dr peanut', 'dr. peanut'] },
  { match: /^over\s*run|overruam/i, canonical: 'Overrun', nameAliases: ['overrun', 'overruam'] },
];

export function canonicalizeBrand(rawBrand: string | null | undefined): string | null {
  const cleaned = (rawBrand ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  const normalized = normalizeImportText(cleaned);
  if (
    !normalized ||
    /^(?:null|undefined|none|nenhuma|nao informada|sem definicao|unknown|desconhecida|generica|sem marca|n\/a|na)$/.test(
      normalized,
    )
  ) {
    return null;
  }
  const matched = BRAND_ALIASES.find((entry) => entry.match.test(normalized));
  return matched ? matched.canonical : cleaned;
}

export function brandAppearsInName(name: string, brand: string): boolean {
  const normName = normalizeImportText(name);
  const canonical = canonicalizeBrand(brand) ?? brand;
  const normBrand = normalizeImportText(canonical);
  if (!normBrand) return true;
  const aliasEntry = BRAND_ALIASES.find((entry) => entry.match.test(normBrand));
  const candidates = aliasEntry
    ? aliasEntry.nameAliases
    : [normBrand, ...(normBrand.split(' ').length > 1 ? [normBrand.split(' ')[0]!] : [])].filter(
        (token) => token.length >= 3,
      );
  return candidates.some((candidate) => {
    const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^| )${escaped}(?:$| )`).test(normName);
  });
}

export function ensureBrandInProductName(
  rawName: string,
  rawBrand: string | null | undefined,
): { name: string; brand: string | null } {
  const dedupedName = rawName
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s+(POTE|REFIL|SACH[EÊ])\s+\1$/i, ' $1');

  const brand = canonicalizeBrand(rawBrand);
  if (!brand || brandAppearsInName(dedupedName, brand)) {
    return { name: dedupedName, brand };
  }

  const brandTag = brand.toUpperCase();
  const trailingPackMatch = dedupedName.match(/^(.*?)\s+(POTE|REFIL|SACH[EÊ])$/i);
  if (trailingPackMatch) {
    return {
      name: `${trailingPackMatch[1]!.trim()} ${brandTag} ${trailingPackMatch[2]!.toUpperCase()}`,
      brand,
    };
  }
  return { name: `${dedupedName} ${brandTag}`, brand };
}

const FLAVOR_PHRASES: Array<{ regex: RegExp; label: string }> = [
  { regex: /\bcookies?\s*(?:&|and|e|n)?\s*cream\b/i, label: 'Cookies & Cream' },
  { regex: /\bdoce\s+de\s+leite\b/i, label: 'Doce de Leite' },
  { regex: /\bchocolate\s+belga\b/i, label: 'Chocolate Belga' },
  { regex: /\bchocolate\s+branco\b/i, label: 'Chocolate Branco' },
  { regex: /\bmilk\s+chocolate\b/i, label: 'Chocolate ao Leite' },
  { regex: /\btorta\s+de\s+lim[aã]o\b/i, label: 'Torta de Limão' },
  { regex: /\bfrutas\s+vermelhas\b/i, label: 'Frutas Vermelhas' },
  { regex: /\bfrutas\s+tropicais\b/i, label: 'Frutas Tropicais' },
  { regex: /\bma[cç][aã]\s+verde\b/i, label: 'Maçã Verde' },
  { regex: /\bsem\s+sabor\b/i, label: 'Sem Sabor' },
  { regex: /\bchocolate\b/i, label: 'Chocolate' },
  { regex: /\bbaunilha\b/i, label: 'Baunilha' },
  { regex: /\bmorango\b/i, label: 'Morango' },
  { regex: /\bbanana\b/i, label: 'Banana' },
  { regex: /\bcaramelo\b/i, label: 'Caramelo' },
  { regex: /\bavel[aã]\b/i, label: 'Avelã' },
  { regex: /\bpistache\b/i, label: 'Pistache' },
  { regex: /\bbeijinho\b/i, label: 'Beijinho' },
  { regex: /\bcoco\b/i, label: 'Coco' },
  { regex: /\bmelancia\b/i, label: 'Melancia' },
  { regex: /\buva\b/i, label: 'Uva' },
  { regex: /\blim[aã]o|limonada\b/i, label: 'Limão' },
  { regex: /\blaranja\b/i, label: 'Laranja' },
  { regex: /\babacaxi\b/i, label: 'Abacaxi' },
  { regex: /\bmaracuj[aá]\b/i, label: 'Maracujá' },
  { regex: /\bp[eê]ssego\b/i, label: 'Pêssego' },
  { regex: /\bmanga\b/i, label: 'Manga' },
  { regex: /\bcaf[eé]\b/i, label: 'Café' },
  { regex: /\bmenta\b/i, label: 'Menta' },
  { regex: /\bnatural\b/i, label: 'Natural' },
  { regex: /\bneutro\b/i, label: 'Neutro' },
  { regex: /\bchocotine|chocotino\b/i, label: 'Chocotine' },
  { regex: /\bchocobear\b/i, label: 'Chocobear' },
  { regex: /\balpine\b/i, label: 'Alpine' },
];

export function extractSizeAndFlavorFromName(rawName: string): {
  sizeLabel: string | null;
  flavor: string | null;
} {
  const cleaned = rawName.replace(/\s+/g, ' ').trim();

  let sizeLabel: string | null = null;
  const sizeMatch = cleaned.match(
    /\b(\d+(?:[.,]\d+)?)\s*(kg|gr|g|mg|mcg|ml|l|c[aá]ps(?:ulas)?|tabs?|tabletes|comprimidos|sach[eê]s|doses|gomas|gummies)\b/i,
  );
  if (sizeMatch) {
    const qty = sizeMatch[1]!.replace(',', '.');
    const unitRaw = sizeMatch[2]!
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
    if (unitRaw === 'gr' || unitRaw === 'g') sizeLabel = `${qty}g`;
    else if (unitRaw === 'kg') sizeLabel = `${qty}kg`;
    else if (unitRaw === 'mg') sizeLabel = `${qty}mg`;
    else if (unitRaw === 'mcg') sizeLabel = `${qty}mcg`;
    else if (unitRaw === 'ml') sizeLabel = `${qty}ml`;
    else if (unitRaw === 'l') sizeLabel = `${qty}L`;
    else if (unitRaw.startsWith('caps')) sizeLabel = `${qty} Cápsulas`;
    else if (unitRaw.startsWith('tab')) sizeLabel = `${qty} Tabletes`;
    else if (unitRaw.startsWith('comp')) sizeLabel = `${qty} Comprimidos`;
    else if (unitRaw.startsWith('sach')) sizeLabel = `${qty} Sachês`;
    else if (unitRaw.startsWith('dose')) sizeLabel = `${qty} Doses`;
    else if (unitRaw.startsWith('gom') || unitRaw.startsWith('gum')) sizeLabel = `${qty} Gomas`;
  }

  let flavor: string | null = null;
  for (const entry of FLAVOR_PHRASES) {
    if (entry.regex.test(cleaned)) {
      flavor = entry.label;
      break;
    }
  }

  return { sizeLabel, flavor };
}
