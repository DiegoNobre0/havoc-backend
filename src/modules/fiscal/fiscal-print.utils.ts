export type NfcePrintItem = {
  codigo: string;
  descricao: string;
  quantidade: number;
  unidade: string;
  valorUnitario: number;
  valorTotal: number;
};

export type NfcePrintPayment = {
  forma: string;
  label: string;
  valor: number;
};

export type NfcePrintPayload = {
  orderCode: string | null;
  ambiente: 'HOMOLOGACAO' | 'PRODUCAO';
  numero: string;
  serie: string;
  chaveAcesso: string;
  protocolo: string;
  dataEmissao: string;
  dataAutorizacao: string;
  emitente: {
    nome: string;
    cnpj: string;
    ie: string;
    logradouro: string;
    numero: string;
    bairro: string;
    cep: string;
    municipio: string;
    uf: string;
    telefone: string;
  };
  destinatario: {
    cpfCnpj: string | null;
    nome: string | null;
  };
  itens: NfcePrintItem[];
  quantidadeItens: number;
  subtotal: number;
  frete: number;
  desconto: number;
  total: number;
  troco: number;
  tributosAproximados: number;
  informacoesComplementares: string | null;
  pagamentos: NfcePrintPayment[];
  qrCode: string | null;
  urlConsulta: string | null;
  vias: string[];
};

const PAYMENT_LABELS: Record<string, string> = {
  '01': 'DINHEIRO',
  '03': 'CARTAO CREDITO',
  '04': 'CARTAO DEBITO',
  '17': 'PIX',
  '99': 'OUTROS',
};

function decodeXmlEntities(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .trim();
}

function extractTag(xml: string, tagName: string): string {
  const match = xml.match(
    new RegExp(
      `<(?:[a-zA-Z0-9_]+:)?${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_]+:)?${tagName}>`,
    ),
  );
  return match ? decodeXmlEntities(match[1] ?? '') : '';
}

function extractBlock(xml: string, tagName: string): string {
  const match = xml.match(
    new RegExp(
      `<(?:[a-zA-Z0-9_]+:)?${tagName}(?:\\s[^>]*)?>[\\s\\S]*?<\\/(?:[a-zA-Z0-9_]+:)?${tagName}>`,
    ),
  );
  return match ? match[0] : '';
}

function extractAllBlocks(xml: string, tagName: string): string[] {
  const regex = new RegExp(
    `<(?:[a-zA-Z0-9_]+:)?${tagName}(?:\\s[^>]*)?>[\\s\\S]*?<\\/(?:[a-zA-Z0-9_]+:)?${tagName}>`,
    'g',
  );
  return xml.match(regex) ?? [];
}

function toNumber(value: string, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function buildNfcePrintPayload(
  xmlBase64: string,
  fallback?: {
    orderCode?: string | null;
    environment?: string | null;
    number?: string | null;
    series?: string | null;
    accessKey?: string | null;
    protocol?: string | null;
  },
): NfcePrintPayload | null {
  if (!xmlBase64?.trim()) return null;
  const xml = Buffer.from(xmlBase64, 'base64').toString('utf8');
  if (!xml.includes('<infNFe') && !xml.includes('<NFe')) return null;

  const ideBlock = extractBlock(xml, 'ide');
  const emitBlock = extractBlock(xml, 'emit');
  const enderEmitBlock = extractBlock(emitBlock, 'enderEmit');
  const destBlock = extractBlock(xml, 'dest');
  const icmsTotBlock = extractBlock(xml, 'ICMSTot');
  const pagBlock = extractBlock(xml, 'pag');
  const infAdicBlock = extractBlock(xml, 'infAdic');
  const protBlock = extractBlock(xml, 'infProt');
  const suplBlock = extractBlock(xml, 'infNFeSupl');

  const tpAmb = extractTag(ideBlock, 'tpAmb');
  const ambiente: 'HOMOLOGACAO' | 'PRODUCAO' =
    tpAmb === '2' || fallback?.environment === 'HOMOLOGACAO' ? 'HOMOLOGACAO' : 'PRODUCAO';

  const nomeFantasia = extractTag(emitBlock, 'xFant');
  const razaoSocial = extractTag(emitBlock, 'xNome');

  const itens: NfcePrintItem[] = extractAllBlocks(xml, 'det').map((detBlock) => {
    const prodBlock = extractBlock(detBlock, 'prod');
    return {
      codigo: extractTag(prodBlock, 'cProd'),
      descricao: extractTag(prodBlock, 'xProd'),
      quantidade: toNumber(extractTag(prodBlock, 'qCom'), 1),
      unidade: extractTag(prodBlock, 'uCom') || 'UN',
      valorUnitario: toNumber(extractTag(prodBlock, 'vUnCom')),
      valorTotal: toNumber(extractTag(prodBlock, 'vProd')),
    };
  });

  const pagamentos: NfcePrintPayment[] = extractAllBlocks(pagBlock, 'detPag').map((detPag) => {
    const forma = extractTag(detPag, 'tPag') || '99';
    return {
      forma,
      label: PAYMENT_LABELS[forma] ?? `FORMA ${forma}`,
      valor: toNumber(extractTag(detPag, 'vPag')),
    };
  });

  const destDoc = extractTag(destBlock, 'CPF') || extractTag(destBlock, 'CNPJ') || null;
  const destNome = extractTag(destBlock, 'xNome') || null;

  return {
    orderCode: fallback?.orderCode ?? null,
    ambiente,
    numero: extractTag(ideBlock, 'nNF') || fallback?.number || '',
    serie: extractTag(ideBlock, 'serie') || fallback?.series || '1',
    chaveAcesso: extractTag(protBlock, 'chNFe') || fallback?.accessKey || '',
    protocolo: extractTag(protBlock, 'nProt') || fallback?.protocol || '',
    dataEmissao: extractTag(ideBlock, 'dhEmi'),
    dataAutorizacao: extractTag(protBlock, 'dhRecbto'),
    emitente: {
      nome: nomeFantasia || razaoSocial || 'Havoc Suplemento',
      cnpj: extractTag(emitBlock, 'CNPJ'),
      ie: extractTag(emitBlock, 'IE'),
      logradouro: extractTag(enderEmitBlock, 'xLgr'),
      numero: extractTag(enderEmitBlock, 'nro'),
      bairro: extractTag(enderEmitBlock, 'xBairro'),
      cep: extractTag(enderEmitBlock, 'CEP'),
      municipio: extractTag(enderEmitBlock, 'xMun'),
      uf: extractTag(enderEmitBlock, 'UF'),
      telefone: extractTag(enderEmitBlock, 'fone'),
    },
    destinatario: {
      cpfCnpj: destDoc,
      nome: destNome,
    },
    itens,
    quantidadeItens: itens.length,
    subtotal: toNumber(extractTag(icmsTotBlock, 'vProd')),
    frete:
      toNumber(extractTag(icmsTotBlock, 'vFrete')) + toNumber(extractTag(icmsTotBlock, 'vOutro')),
    desconto: toNumber(extractTag(icmsTotBlock, 'vDesc')),
    total: toNumber(extractTag(icmsTotBlock, 'vNF')),
    troco: toNumber(extractTag(pagBlock, 'vTroco')),
    tributosAproximados: toNumber(extractTag(icmsTotBlock, 'vTotTrib')),
    informacoesComplementares: extractTag(infAdicBlock, 'infCpl') || null,
    pagamentos,
    qrCode: extractTag(suplBlock, 'qrCode') || null,
    urlConsulta: extractTag(suplBlock, 'urlChave') || null,
    vias: ['1ª VIA - CONSUMIDOR', '2ª VIA - ESTABELECIMENTO'],
  };
}
