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

const NON_SUPPLEMENT_CATEGORY_REGEX = /\b(?:vestuario|calcados|roupas)\b/i;

const NON_SUPPLEMENT_NAME_REGEX =
  /\b(?:bermuda|camisa|camiseta|regata|calca|short|shorts|legging|top|conjunto|agasalho|moletom|jaqueta|meia|meias|sapatilha|tenis|chinelo|sacola|bolsa|mochila|necessaire|pochete|luva|luvas|caleira|palmar|mini palma|strap|munhequeira|joelheira|cotoveleira|caneleira|tornozeleira|cinta|cinturao|faixa|bandagem|mini band|hip band|theraband|elastico|corda|cone|chapeu chines|escada|tapete|colchonete|barra de exercicio|barra de exercicios|barra de porta|roda abdominal|hand grip|maxgrip|coqueteleira|coquiteleira|shaker|galao|garrafa|squeeze|copo|caneca|bone|touca|viseira|toalha|porta caps|porta comprimido|chaveiro|adesivo)\b/i;

/** Returns true when a product is apparel, footwear, bag, or gym accessory rather than a supplement. */
export function isNonSupplementItem(name: string, categories?: string[]): boolean {
  if (categories?.some((cat) => NON_SUPPLEMENT_CATEGORY_REGEX.test(normalizeImportText(cat)))) {
    return true;
  }
  const norm = normalizeImportText(name);
  if (!norm) return false;
  // Pré-treino Bone Crusher e suplemento de fibras Natural Fiber não são acessórios.
  if (/\bbone\s+crusher\b|\bnatural\s+fiber\b/i.test(norm)) {
    return false;
  }
  if (NON_SUPPLEMENT_NAME_REGEX.test(norm)) {
    return true;
  }
  // "bag" sem peso de suplemento em pó (g/kg) costuma ser bolsa/sacola.
  if (/\bbag\b/i.test(norm) && !/\b\d+(?:[.,]\d+)?\s*(?:kg|gr|g|lb)\b/i.test(norm)) {
    return true;
  }
  return false;
}

const BRAND_ALIASES: Array<{ match: RegExp; canonical: string; nameAliases: string[] }> = [
  {
    match: /^(?:integral\s*medica|integralmedica|integral)$/i,
    canonical: 'Integralmédica',
    nameAliases: ['integralmedica', 'integral medica', 'integral'],
  },
  {
    match: /^(?:max\s*titanium|maxtitanium)$/i,
    canonical: 'Max Titanium',
    nameAliases: ['max titanium', 'maxtitanium', 'mass titanium', 'max'],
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
  { match: /^dux/i, canonical: 'Dux Nutrition', nameAliases: ['dux nutrition', 'dux'] },
  { match: /^probiotica/i, canonical: 'Probiótica', nameAliases: ['probiotica'] },
  { match: /^universal/i, canonical: 'Universal', nameAliases: ['universal'] },
  { match: /^darkness/i, canonical: 'Darkness', nameAliases: ['darkness'] },
  { match: /^(?:ftw|fitoway)/i, canonical: 'FTW', nameAliases: ['ftw', 'fitoway'] },
  { match: /^growth/i, canonical: 'Growth', nameAliases: ['growth'] },
  {
    match: /^(?:optimum(?:\s*nutrition)?|on)$/i,
    canonical: 'Optimum Nutrition',
    nameAliases: ['optimum nutrition', 'optimum', 'on'],
  },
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
  { match: /^nc(?:\s*extreme)?$/i, canonical: 'NC Extreme', nameAliases: ['nc extreme', 'nc'] },
  { match: /^hidro(?:light)?$/i, canonical: 'Hidrolight', nameAliases: ['hidrolight', 'hidro'] },
  {
    match: /^nutrition\s*(?:'?all|39(?:\s*all)?)/i,
    canonical: "Nutrition'all",
    nameAliases: ['nutritionall', 'nutrition all', 'nutrition 39 all', 'nutrition 39'],
  },
  {
    match: /^acte(?:\s*sports)?$/i,
    canonical: 'Acte Sports',
    nameAliases: ['acte sports', 'acte'],
  },
  { match: /^fiber(?:\s*oficial)?$/i, canonical: 'Fiber', nameAliases: ['fiber'] },
  { match: /^mith(?:\s*oficial)?$/i, canonical: 'Mith', nameAliases: ['mith'] },
  { match: /^nutrify$/i, canonical: 'Nutrify', nameAliases: ['nutrify'] },
  { match: /^kestal$/i, canonical: 'Kestal', nameAliases: ['kestal'] },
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

/** Collapses adjacent duplicate brand, weight, and packaging tokens in a product name. */
export function cleanProductNameArtifacts(rawName: string): string {
  return rawName
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s+amp\s+/gi, ' & ')
    .replace(/(?:^|\s)MAX(?:TITANIUM)?\s+MAX\s+TITANIUM(?=$|\s)/gi, ' MAX TITANIUM')
    .replace(/(?:^|\s)BODY\s+BODYACTION(?=$|\s)/gi, ' BODYACTION')
    .replace(
      /(?:^|\s)INTEGRAL(?:\s+MEDICA|MEDICA)?\s+INTEGRALM[EÉ]DICA(?=$|\s)/gi,
      ' INTEGRALMÉDICA',
    )
    .replace(/(?:^|\s)NC\s+NC\s+EXTREME(?=$|\s)/gi, ' NC EXTREME')
    .replace(/(?:^|\s)HIDRO\s+HIDROLIGHT(?=$|\s)/gi, ' HIDROLIGHT')
    .replace(/(?:^|\s)UNDER\s+UNDER\s+LABZ(?=$|\s)/gi, ' UNDER LABZ')
    .replace(/(?:^|\s)DUX\s+DUX\s+NUTRITION(?=$|\s)/gi, ' DUX NUTRITION')
    .replace(/(?:^|\s)(\d+(?:[.,]\d+)?(?:G|GR|KG|ML|CAPS))\s+\1(?=$|\s)/gi, ' $1')
    .replace(/(?:^|\s)(POTE|REFIL|SACH[EÊ])\s+\1(?=$|\s)/gi, ' $1')
    .replace(/\s+/g, ' ')
    .trim();
}

export function ensureBrandInProductName(
  rawName: string,
  rawBrand: string | null | undefined,
): { name: string; brand: string | null } {
  const dedupedName = cleanProductNameArtifacts(rawName);

  const brand = canonicalizeBrand(rawBrand);
  if (!brand || brandAppearsInName(dedupedName, brand)) {
    return { name: dedupedName, brand };
  }

  const brandTag = brand.toUpperCase();
  const trailingPackMatch = dedupedName.match(/^(.*?)\s+(POTE|REFIL|SACH[EÊ])$/i);
  if (trailingPackMatch) {
    return {
      name: cleanProductNameArtifacts(
        `${trailingPackMatch[1]!.trim()} ${brandTag} ${trailingPackMatch[2]!.toUpperCase()}`,
      ),
      brand,
    };
  }
  return { name: cleanProductNameArtifacts(`${dedupedName} ${brandTag}`), brand };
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

  if (isNonSupplementItem(cleaned)) {
    let sizeLabel: string | null = null;
    const volumeMatch = cleaned.match(/\b(\d+(?:[.,]\d+)?)\s*(ml|l)\b/i);
    const shoeRangeMatch = cleaned.match(
      /\b((?:3[3-9]|4[0-6])(?:\/(?:3[3-9]|4[0-6])){1,2}|(?:3[3-9]|4[0-6])\s+(?:3[4-9]|4[0-6]))\b/,
    );
    const letterSizeMatch = cleaned.match(/\b(PP|P\/M|G\/GG|XGG|XG|GG|P|M|G|ÚNICO|UNICO)\b/i);
    const singleShoeMatch =
      /\b(?:t[eê]nis|sapatilha|meia|meias|chinelo)\b/i.test(cleaned) &&
      cleaned.match(/\b(3[4-9]|4[0-6])\b(?![\d/])/);

    if (volumeMatch) {
      const qty = volumeMatch[1]!.replace(',', '.');
      const unit = volumeMatch[2]!.toLowerCase() === 'l' ? 'L' : 'ml';
      sizeLabel = `${qty}${unit}`;
    } else if (shoeRangeMatch) {
      sizeLabel = shoeRangeMatch[1]!.replace(/\s+/g, '/');
    } else if (singleShoeMatch) {
      sizeLabel = singleShoeMatch[1]!;
    } else if (letterSizeMatch) {
      const token = letterSizeMatch[1]!.toUpperCase();
      sizeLabel = token === 'UNICO' ? 'Único' : token;
    }

    return { sizeLabel, flavor: null };
  }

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

const PROTEIN_GENERIC_CATEGORIES = new Set([
  'whey protein',
  'whey concentrado',
  'whey isolado',
  'whey hidrolisado',
  'whey blend',
  'whey 3w / blend',
  'whey sem lactose',
  'albumina',
  'proteina do ovo',
  'albumina / proteina do ovo',
  'proteina',
  'proteina de carne',
  'proteina da carne',
  'proteina vegana',
]);

function normalizeCategoryKey(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function canonicalizeSimpleCategory(value: string): string | null {
  const key = normalizeCategoryKey(value);
  if (!key) return null;
  if (key === 'albumina' || key === 'proteina do ovo' || key === 'albumina / proteina do ovo') {
    return 'Albumina / Proteína do Ovo';
  }
  if (key === 'proteina de carne' || key === 'proteina da carne') {
    return 'Proteína da Carne';
  }
  if (key === 'whey blend' || key === 'whey 3w / blend' || key === 'whey 3w') {
    return 'Whey 3W / Blend';
  }
  if (key === 'hipercalorico' || key === 'hipercaloricos') {
    return 'Hipercalórico';
  }
  return value.trim();
}

function isProteinSnackOrBar(normalizedText: string): boolean {
  if (
    /\b(?:barra|barrinha|crisp bar|soft bar|wafer|sublime|pipoca|pasta(?: de)? amendoim|dr\.?\s*peanut|castanha|energel)\b/i.test(
      normalizedText,
    )
  ) {
    return true;
  }
  if (
    /\bcookies?\b/i.test(normalizedText) &&
    !/(?:whey|\bw100\b|protein\s*crush|proteina\s*do\s*ovo|mass|creamass|creatin)/i.test(
      normalizedText,
    )
  ) {
    return true;
  }
  return false;
}

export function normalizeProteinCategories(params: {
  name: string;
  description?: string | null | undefined;
  ingredients?: string | null | undefined;
  allergenStatement?: string | null | undefined;
  categories?: readonly string[] | null | undefined;
}): string[] {
  const rawCategories = (params.categories ?? [])
    .map(canonicalizeSimpleCategory)
    .filter((value): value is string => Boolean(value));

  const dedupRaw = [...new Set(rawCategories)];
  const normName = normalizeCategoryKey(params.name);
  const normIngredients = normalizeCategoryKey(params.ingredients ?? '');
  const normAllergens = normalizeCategoryKey(params.allergenStatement ?? '');
  const normCombined = `${normName} ${normalizeCategoryKey(params.description ?? '')} ${normIngredients}`;

  if (isNonSupplementItem(params.name) || isProteinSnackOrBar(normName)) {
    return dedupRaw.filter(
      (category) => !PROTEIN_GENERIC_CATEGORIES.has(normalizeCategoryKey(category)),
    );
  }

  if (
    /\b(?:hipercalorico|mass titanium|mass gainer|creamass|hardmass|masstodon|captain gainer)\b/i.test(
      normName,
    )
  ) {
    const others = dedupRaw.filter((category) => {
      const key = normalizeCategoryKey(category);
      return (
        !PROTEIN_GENERIC_CATEGORIES.has(key) && key !== 'suplementos' && key !== 'hipercalorico'
      );
    });
    return ['Hipercalórico', ...others];
  }

  if (/\brecovery\s*4\s*:?\s*1\b/i.test(normName)) {
    const others = dedupRaw.filter(
      (category) => !PROTEIN_GENERIC_CATEGORIES.has(normalizeCategoryKey(category)),
    );
    return others.length > 0 ? others : ['Recuperação'];
  }

  if (/\b(?:albumina|euvo|proteina do ovo)\b/i.test(normName)) {
    const others = dedupRaw.filter(
      (category) => !PROTEIN_GENERIC_CATEGORIES.has(normalizeCategoryKey(category)),
    );
    return ['Albumina / Proteína do Ovo', ...others];
  }

  if (
    /\b(?:beef protein|carnibol)\b/i.test(normName) ||
    /proteina\s+(?:isolada\s+|hidrolisada\s+)?(?:de|da)\s+carne|proteina\s+de\s+origem\s+bovina/.test(
      normCombined,
    )
  ) {
    const others = dedupRaw.filter(
      (category) => !PROTEIN_GENERIC_CATEGORIES.has(normalizeCategoryKey(category)),
    );
    return ['Proteína da Carne', ...others];
  }

  if (
    /\b(?:(?:protein|isofort|whey)\s*plant|vegan\s*tasty|proteina\s*vegana|plant\s*protein)\b/i.test(
      normName,
    ) ||
    (/proteina isolada de ervilha|proteina de arroz|proteina de girassol/.test(normIngredients) &&
      !/\bwhey\b/i.test(normName))
  ) {
    const others = dedupRaw.filter((category) => {
      const key = normalizeCategoryKey(category);
      return !PROTEIN_GENERIC_CATEGORIES.has(key) && key !== 'suplementos';
    });
    return ['Proteína Vegana', ...others];
  }

  const isConcentratedCoreLine =
    /\b(?:100\s*%?\s*whey(?!\s*hd)|100\s*whey|whey\s*100\s*%?\s*(?:pure|power)|iwhey\s*100|w100|gold\s*whey|nuclear\s*whey|protein\s*crush|blus?ter\s*whey|noble\s*(?:purity\s*)?whey|whey\s*noble|whey\s*vinix|whey\s*(?:protein\s*)?concentrad[oa])\b/i.test(
      normName,
    ) || /\bpote\s+chocolate\s+tradicional\s+450g\s+mu\b/i.test(normName);

  const isWhey =
    /\bwhey\b|\bwpc\b|\bisofort\b|\bprotein\s*crush\b|\bpote\s+chocolate\s+tradicional\s+450g\s+mu\b/i.test(
      normName,
    ) || dedupRaw.some((category) => normalizeCategoryKey(category).startsWith('whey'));

  if (!isWhey) {
    return dedupRaw.filter((category) => normalizeCategoryKey(category) !== 'proteina');
  }

  const isIsolateDefinition = /\bisolate\s*definition\b/i.test(normName);
  const is3WBlend =
    isIsolateDefinition ||
    /\b(?:3\s*w|3\s*whey|3whey|tasty\s*whey|fresh\s*whey|whey\s*100\s*%?\s*hd|100\s*%?\s*hd|whey\s*best|best\s*whey|whey\s*blend)\b/i.test(
      normName,
    ) ||
    (!isConcentratedCoreLine &&
      /proteina[^\n,.]*concentrada/.test(normIngredients) &&
      (/proteina[^\n,.]*isolada/.test(normIngredients) ||
        /proteina[^\n,.]*hidrolisada/.test(normIngredients)));

  const isHydro =
    /\b(?:iso\s*hydro|hydro\s*whey|whey\s*hidrolisad[oa]|isolate\s*prime\s*whey)\b/i.test(normName);

  const isIso =
    isIsolateDefinition ||
    (!is3WBlend &&
      !isConcentratedCoreLine &&
      /\b(?:iso\s*whey|isofort|iso\s*hydro|isolate\s*prime|whey\s*(?:protein\s*)?isolad[oa]|whey\s*zero)\b/i.test(
        normName,
      ));

  const isConc = !is3WBlend && !isHydro && !isIso && isConcentratedCoreLine;

  const isSemLactose =
    /\b(?:zero\s*lactose|sem\s*lactose|lacfree|0%\s*lactose|isolate\s*prime\s*whey)\b/i.test(
      normName,
    ) || /nao contem lactose|zero lactose|sem lactose|livre de lactose/.test(normAllergens);

  const subtypes: string[] = [];
  if (isConc) subtypes.push('Whey Concentrado');
  if (isHydro) subtypes.push('Whey Hidrolisado');
  if (isIso) subtypes.push('Whey Isolado');
  if (is3WBlend) subtypes.push('Whey 3W / Blend');
  if (isSemLactose) subtypes.push('Whey Sem Lactose');

  if (subtypes.length === 0) {
    for (const existing of dedupRaw) {
      const key = normalizeCategoryKey(existing);
      if (
        key === 'whey concentrado' ||
        key === 'whey isolado' ||
        key === 'whey hidrolisado' ||
        key === 'whey 3w / blend' ||
        key === 'whey sem lactose'
      ) {
        subtypes.push(existing);
      }
    }
  }

  const nonWheyOthers = dedupRaw.filter((category) => {
    const key = normalizeCategoryKey(category);
    return !PROTEIN_GENERIC_CATEGORIES.has(key) && key !== 'suplementos';
  });

  return [...new Set([...subtypes, 'Whey Protein', ...nonWheyOthers])];
}

export type ExistingImportUpdateInput = {
  existingStock: number;
  existingIsActive: boolean;
  controlsBatch: boolean;
  incomingStock: number;
  incomingPrice: number;
  incomingCost?: number | undefined;
};

/**
 * Monta o payload mínimo de atualização para produtos já existentes na reimportação CLIPP/PDF:
 * atualiza apenas estoque, preço, custo e status ativo, preservando nome, marca, categorias, foto, ficha e fiscal.
 */
export function buildExistingProductImportUpdateData(input: ExistingImportUpdateInput) {
  const canReconcileStock = !input.controlsBatch;
  const stockChanged = canReconcileStock && input.existingStock !== input.incomingStock;
  return {
    canReconcileStock,
    stockChanged,
    data: {
      price: input.incomingPrice,
      ...(input.incomingCost !== undefined ? { cost_price: input.incomingCost } : {}),
      ...(canReconcileStock ? { stock: input.incomingStock } : {}),
      isActive: canReconcileStock ? input.incomingStock > 0 : input.existingIsActive,
      deletedAt: null as null,
    },
  };
}
