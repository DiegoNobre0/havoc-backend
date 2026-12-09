import { isNonSupplementItem } from './product-import.utils.js';
import { gtinType } from './stock.utils.js';

export type ClippInventoryFiscal = {
  ncm?: string;
  cest?: string | null;
  cfop?: string;
  csosn?: '102' | '400' | '500';
  pisCst?: '49' | '99';
  cofinsCst?: '49' | '99';
  origin?: number;
  taxableUnit?: string;
};

export type ClippInventoryItem = {
  sku: string;
  name: string;
  barcode?: string;
  categoryGroup?: string;
  unit?: string;
  stock: number;
  price: number;
  cost?: number;
  quantityPrice: number;
  quantityCost: number;
  fiscal?: ClippInventoryFiscal;
};

export type ImportedPackaging = 'POTE' | 'REFIL' | 'SACHE';

const UNIT_OR_SNACK_FORMAT_REGEX =
  /(?:\d+\s*(?:c[aá]ps(?:ulas)?|comp(?:rimidos)?|tabs?|tabletes?|tablets?|gomas|gummies|ml|l|gotas)\b|\b(?:c[aá]ps(?:ulas)?|comprimidos|tabletes|tablets|barra|barrinha|crisp\s*bar|protein\s*bar|wafer|cookie|brownie|pipoca|pa[cç]oca|energel|gel\s+energ|shot|lata)\b)/i;

function isLargePowderWeight(name: string): boolean {
  if (/\b\d+(?:[.,]\d+)?\s*kg\b/i.test(name)) return true;
  const gramMatch = name.match(/\b(\d+(?:[.,]\d+)?)\s*(?:gr|g)\b/i);
  if (!gramMatch) return false;
  const grams = Number(gramMatch[1]!.replace(',', '.'));
  return Number.isFinite(grams) && grams >= 150;
}

export function formatImportedProductNameAndPackaging(
  rawName: string,
  hints?: { packaging?: string | null; description?: string | null },
): { name: string; packaging: ImportedPackaging | null } {
  const baseName = rawName.replace(/\s+/g, ' ').trim();

  if (isNonSupplementItem(baseName)) {
    const cleanedName = baseName.replace(/\s+(?:POTE|REFIL|SACH[EÊ])$/i, '').trim();
    return { name: cleanedName, packaging: null };
  }

  if (UNIT_OR_SNACK_FORMAT_REGEX.test(baseName)) {
    if (/\bsach[eê]\b/i.test(baseName)) {
      return { name: baseName, packaging: 'SACHE' };
    }
    if (/\brefil\b/i.test(baseName)) {
      return { name: baseName, packaging: 'REFIL' };
    }
    return { name: baseName, packaging: null };
  }

  const largePowder = isLargePowderWeight(baseName);
  let packaging: ImportedPackaging | null = null;

  if (
    hints?.packaging === 'REFIL' ||
    /\b(?:refil|refill|pacote|pouch|stand[\s-]?up|zip\s*lock)\b/i.test(baseName)
  ) {
    packaging = 'REFIL';
  } else if (
    /\b(?:sach[eê]s?|dose\s*[uú]nica|single\s*dose)\b/i.test(baseName) ||
    (!largePowder && hints?.packaging === 'SACHE')
  ) {
    packaging = 'SACHE';
  } else if (
    hints?.packaging === 'POTE' ||
    /\b(?:pote|frasco|jar|lata|tubo)\b/i.test(baseName) ||
    (largePowder &&
      hints?.packaging === 'SACHE' &&
      !/\b(?:display|cx|caixa|sach[eê])\b/i.test(baseName))
  ) {
    packaging = 'POTE';
  }

  let formattedName = baseName;
  if (packaging === 'REFIL' && !/(?:^|\s)refil(?=$|\s)/i.test(formattedName)) {
    formattedName = `${formattedName} REFIL`;
  } else if (packaging === 'SACHE' && !/(?:^|\s)sach[eê]s?(?=$|\s)/i.test(formattedName)) {
    formattedName = `${formattedName} SACHÊ`;
  } else if (
    packaging === 'POTE' &&
    (hints?.packaging === 'POTE' || (largePowder && hints?.packaging === 'SACHE')) &&
    !/(?:^|\s)(?:pote|frasco|lata|tubo|refil|sach[eê]s?|caps|c[aá]psulas?|barra|dose|coqueteleira)(?=$|\s)/i.test(
      formattedName,
    )
  ) {
    formattedName = `${formattedName} POTE`;
  }

  return { name: formattedName, packaging };
}

export type ClippInventoryParseError = {
  sku: string | null;
  record: string;
  reason: string;
};

const BRAZILIAN_DECIMAL = /\d{1,3}(?:\.\d{3})*,\d{2}/g;

function parseBrazilianDecimal(value: string) {
  return Number(value.replace(/\./g, '').replace(',', '.'));
}

function roundCurrency(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function isNoiseLine(line: string) {
  const normalized = line.trim();
  return (
    !normalized ||
    /^<\/?(?:PARSED TEXT|IMAGE)\b/i.test(normalized) ||
    /^A ALVES OLIVEIRA LTDA$/i.test(normalized) ||
    /^(?:CNPJ:|RUA |Fone:|Página \d+\/\d+)/i.test(normalized) ||
    /^\d{5}-\d{3}\s+-/.test(normalized) ||
    /^Totalização do Estoque$/i.test(normalized) ||
    /^Código\s+Descrição\s+Quantidade/i.test(normalized) ||
    /^Relatório gerado em/i.test(normalized) ||
    /^Totais:/i.test(normalized)
  );
}

function parseRecord(record: string): ClippInventoryItem {
  const codeMatch = record.match(/^\s*(\d+)\s+/);
  if (!codeMatch) throw new Error('Código do produto não encontrado.');

  const matches = [...record.matchAll(BRAZILIAN_DECIMAL)];
  if (matches.length < 5) throw new Error('As cinco colunas numéricas não foram encontradas.');
  // The PDF extractor may append the report totals to the final product row.
  // The product columns are always the first five monetary values in a record.
  const fields = matches.slice(0, 5);
  const values = fields.map((match) => parseBrazilianDecimal(match[0]));
  const [stock, price, quantityPrice, quantityCost] = values;
  if ([stock, price, quantityPrice, quantityCost].some((value) => !Number.isFinite(value))) {
    throw new Error('O registro contém um número inválido.');
  }
  if (!Number.isInteger(stock) || stock < 0) {
    throw new Error('A quantidade precisa ser um número inteiro não negativo.');
  }
  if (price <= 0 || quantityPrice < 0 || quantityCost < 0) {
    throw new Error('Preço ou custo inválido.');
  }

  const expectedTotal = roundCurrency(stock * price);
  if (Math.abs(expectedTotal - quantityPrice) > 0.02) {
    throw new Error(
      `Qtd x Preço inconsistente: esperado ${expectedTotal.toFixed(2)}, recebido ${quantityPrice.toFixed(2)}.`,
    );
  }

  const lastField = fields.at(-1)!;
  let nameText = record.slice(0, lastField.index! + lastField[0].length);
  for (const field of [...fields].reverse()) {
    const index = field.index!;
    nameText = `${nameText.slice(0, index)} ${nameText.slice(index + field[0].length)}`;
  }
  let name = nameText
    .replace(/^\s*\d+\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!name) throw new Error('Descrição do produto não encontrada.');

  let barcode: string | undefined;
  const barcodeCandidates = name.match(/\b\d{8}(?:\d{4,6})?\b/g) ?? [];
  for (const candidate of barcodeCandidates) {
    if (gtinType(candidate)) {
      barcode = candidate;
      name = name
        .replace(new RegExp(`(?:^|\\s)${candidate}(?=\\s|$)`), ' ')
        .replace(/\s+/g, ' ')
        .trim();
      break;
    }
  }

  return {
    sku: codeMatch[1]!,
    name: name || barcode || codeMatch[1]!,
    ...(barcode ? { barcode } : {}),
    stock,
    price,
    ...(stock > 0 ? { cost: roundCurrency(quantityCost / stock) } : {}),
    quantityPrice,
    quantityCost,
  };
}

export function parseClippInventoryText(text: string) {
  const items: ClippInventoryItem[] = [];
  const errors: ClippInventoryParseError[] = [];
  let current: string[] = [];
  let insideTable = false;
  const hasTableHeaders = /^Código\s+Descrição\s+Quantidade/im.test(text);

  const flush = () => {
    if (current.length === 0) return;
    const record = current.join(' ').replace(/\s+/g, ' ').trim();
    const sku = record.match(/^\s*(\d+)\s+/)?.[1] ?? null;
    try {
      items.push(parseRecord(record));
    } catch (error) {
      errors.push({
        sku,
        record,
        reason: error instanceof Error ? error.message : 'Registro inválido.',
      });
    }
    current = [];
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (/^Código\s+Descrição\s+Quantidade/i.test(trimmed)) {
      insideTable = true;
      continue;
    }
    if (/^(?:Relatório gerado em|Totais:)/i.test(trimmed)) {
      flush();
      insideTable = false;
      continue;
    }
    if (hasTableHeaders && !insideTable) continue;
    if (isNoiseLine(rawLine)) continue;
    const line = trimmed;
    if (/^\d+\s+/.test(line)) flush();
    if (current.length > 0 || /^\d+\s+/.test(line)) current.push(line);
  }
  flush();

  return { items, errors };
}

const HTML_ENTITY_MAP: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  agrave: 'à',
  aacute: 'á',
  acirc: 'â',
  atilde: 'ã',
  ccedil: 'ç',
  eacute: 'é',
  ecirc: 'ê',
  iacute: 'í',
  oacute: 'ó',
  ocirc: 'ô',
  otilde: 'õ',
  uacute: 'ú',
  uuml: 'ü',
  Agrave: 'À',
  Aacute: 'Á',
  Acirc: 'Â',
  Atilde: 'Ã',
  Ccedil: 'Ç',
  Eacute: 'É',
  Ecirc: 'Ê',
  Iacute: 'Í',
  Oacute: 'Ó',
  Ocirc: 'Ô',
  Otilde: 'Õ',
  Uacute: 'Ú',
  ordf: 'ª',
  ordm: 'º',
  raquo: '»',
};

function decodeHtmlCell(raw: string): string {
  return raw
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&([a-zA-Z]+);/g, (full, name) => HTML_ENTITY_MAP[name] ?? full)
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeHeaderKey(value: string): string {
  return value
    .replace(/^[»\s]+/, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function formatCategoryGroupLabel(group: string): string {
  const trimmed = group.replace(/\s+/g, ' ').trim();
  if (!trimmed) return '';
  const minor = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'em', 'para', 'com']);
  return trimmed
    .toLowerCase()
    .split(' ')
    .map((word, index) => {
      if (index > 0 && minor.has(word)) return word;
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(' ');
}

function parseClippHtmlNumber(raw: string): number {
  const cleaned = raw.replace(/\s+/g, '').replace(/\./g, '').replace(',', '.');
  return cleaned ? Number(cleaned) : Number.NaN;
}

function extractHtmlRows(html: string): string[][] {
  const rawRows = html.split(/<tr\b[^>]*>/i).slice(1);
  return rawRows.map((rowHtml) => {
    const splitter = /<\/t[dh]>/i.test(rowHtml) ? /<\/t[dh]>/i : /<t[dh]\b[^>]*>/i;
    const cells = rowHtml.split(splitter).map(decodeHtmlCell);
    if (cells.length > 0 && cells[cells.length - 1] === '') {
      cells.pop();
    }
    return cells;
  });
}

function buildHtmlFiscal(params: {
  rawNcm: string;
  rawCest: string;
  rawCsosn: string;
  rawCfop: string;
  rawPisCst: string;
  rawCofinsCst: string;
  unit: string;
}): ClippInventoryFiscal | undefined {
  const ncmDigits = params.rawNcm.replace(/\D/g, '');
  const cestDigits = params.rawCest.replace(/\D/g, '');
  const validNcm = /^\d{8}$/.test(ncmDigits) ? ncmDigits : undefined;
  const validCest = /^\d{7}$/.test(cestDigits) ? cestDigits : null;

  let csosn: '102' | '400' | '500' | undefined;
  let cfop: string | undefined;

  if (params.rawCsosn === '500') {
    if (validCest) {
      csosn = '500';
      cfop = params.rawCfop === '5405' ? '5405' : '5405';
    } else {
      // Simples Nacional ME: sem CEST válido, normaliza CSOSN 500 -> 102 / CFOP 5102 para evitar rejeição na NFC-e.
      csosn = '102';
      cfop = '5102';
    }
  } else if (params.rawCsosn === '400') {
    csosn = '400';
    cfop = '5102';
  } else if (params.rawCsosn === '102' || validNcm) {
    csosn = '102';
    cfop = '5102';
  }

  const pisCst = params.rawPisCst === '49' || params.rawPisCst === '99' ? params.rawPisCst : '49';
  const cofinsCst =
    params.rawCofinsCst === '49' || params.rawCofinsCst === '99' ? params.rawCofinsCst : '49';
  const taxableUnit = params.unit || 'UN';

  if (!validNcm && !csosn) return undefined;

  return {
    ...(validNcm ? { ncm: validNcm } : {}),
    cest: validCest,
    ...(cfop ? { cfop } : {}),
    ...(csosn ? { csosn } : {}),
    pisCst,
    cofinsCst,
    origin: 0,
    taxableUnit,
  };
}

export function isClippHtmlBuffer(buffer: Buffer): boolean {
  const head = buffer.subarray(0, 512).toString('latin1').trimStart();
  if (head.startsWith('%PDF-')) return false;
  return (
    /^<(?:!doctype\s+html|html|head|meta|body|table|thead|tbody|tr)\b/i.test(head) ||
    /<table\b/i.test(head) ||
    /<tr\b/i.test(head)
  );
}

export function decodeClippHtmlBuffer(buffer: Buffer): string {
  const head = buffer.subarray(0, 1024).toString('latin1');
  const hasUtf8Bom = buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
  const hasUtf8Meta = /charset\s*=\s*["']?\s*utf-8/i.test(head);
  if (hasUtf8Bom || hasUtf8Meta) {
    return new TextDecoder('utf-8').decode(buffer);
  }
  return new TextDecoder('windows-1252').decode(buffer);
}

export function parseClippHtmlExport(buffer: Buffer) {
  const html = decodeClippHtmlBuffer(buffer);
  const rows = extractHtmlRows(html);
  const headerIndex = rows.findIndex((cells) => {
    const normalized = cells.map(normalizeHeaderKey);
    return normalized.includes('codigo') && normalized.includes('descricao');
  });

  if (headerIndex === -1) {
    throw new Error('Cabeçalho da tabela CLIPP (Código / Descrição) não encontrado no HTML.');
  }

  const headerKeys = rows[headerIndex]!.map(normalizeHeaderKey);
  const col = (name: string) => headerKeys.indexOf(normalizeHeaderKey(name));

  const idx = {
    sku: col('codigo'),
    name: col('descricao'),
    group: col('grupo'),
    unit: col('und.'),
    price: col('preco'),
    stock: col('qtd. estoque'),
    cost: col('custo'),
    barcode: col('codigo de barras'),
    csosn: col('csosn'),
    cofins: col('cst cofins'),
    pis: col('cst pis'),
    cest: col('cest'),
    status: col('status'),
    ncm: col('ncm'),
    cfop: col('cfop ecf/cfe') !== -1 ? col('cfop ecf/cfe') : col('cfop nfe'),
  };

  const items: ClippInventoryItem[] = [];
  const errors: ClippInventoryParseError[] = [];

  for (let i = headerIndex + 1; i < rows.length; i++) {
    const cells = rows[i]!;
    if (cells.length < 4) continue;

    const get = (columnIdx: number) => (columnIdx >= 0 ? (cells[columnIdx] ?? '').trim() : '');
    const sku = get(idx.sku);
    const name = get(idx.name);

    // Ignora linha final de totalização ou separadores vazios
    if (!sku && !name) continue;
    if (/^totais?:?$/i.test(sku) || /^totais?:?$/i.test(name)) continue;

    try {
      if (!sku) throw new Error('Código (SKU) do produto não encontrado.');
      if (!name) throw new Error('Descrição do produto não encontrada.');

      const price = parseClippHtmlNumber(get(idx.price));
      if (!Number.isFinite(price) || price <= 0) {
        throw new Error(`Preço inválido (${get(idx.price) || 'vazio'}).`);
      }

      const rawStockStr = get(idx.stock);
      const parsedStock = rawStockStr ? parseClippHtmlNumber(rawStockStr) : 0;
      if (!Number.isFinite(parsedStock) || parsedStock < 0) {
        throw new Error(`Estoque inválido (${rawStockStr}).`);
      }
      const stock = Math.round(parsedStock);

      const rawCostStr = get(idx.cost);
      const parsedCost = rawCostStr ? parseClippHtmlNumber(rawCostStr) : Number.NaN;
      const cost =
        Number.isFinite(parsedCost) && parsedCost >= 0 ? roundCurrency(parsedCost) : undefined;

      const rawBarcode = get(idx.barcode).replace(/\s+/g, '');
      const barcode = rawBarcode && gtinType(rawBarcode) ? rawBarcode : undefined;

      const rawUnit = get(idx.unit).toUpperCase() || 'UN';
      const categoryGroup = formatCategoryGroupLabel(get(idx.group));
      const fiscal = buildHtmlFiscal({
        rawNcm: get(idx.ncm),
        rawCest: get(idx.cest),
        rawCsosn: get(idx.csosn),
        rawCfop: get(idx.cfop),
        rawPisCst: get(idx.pis),
        rawCofinsCst: get(idx.cofins),
        unit: rawUnit,
      });

      items.push({
        sku,
        name,
        ...(barcode ? { barcode } : {}),
        ...(categoryGroup ? { categoryGroup } : {}),
        unit: rawUnit,
        stock,
        price: roundCurrency(price),
        ...(cost !== undefined ? { cost } : {}),
        quantityPrice: roundCurrency(stock * price),
        quantityCost: cost !== undefined ? roundCurrency(stock * cost) : 0,
        ...(fiscal ? { fiscal } : {}),
      });
    } catch (error) {
      errors.push({
        sku: sku || null,
        record: `${sku} ${name}`.trim(),
        reason: error instanceof Error ? error.message : 'Linha HTML inválida.',
      });
    }
  }

  return { items, errors };
}
