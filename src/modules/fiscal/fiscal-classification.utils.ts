export type FiscalEvidenceCandidate = {
  source: 'GTIN' | 'DFE_XML' | 'MANUAL';
  ncm: string | null;
  cest: string | null;
  inboundTaxCode: string | null;
};

export type FiscalRuleCandidate = {
  id: string;
  status: 'DRAFT' | 'APPROVED' | 'DISABLED';
  ncm: string;
  cest: string | null;
  inboundTaxCode: string | null;
  profile: 'CSOSN_102' | 'CSOSN_400' | 'CSOSN_500';
  outputCfop: string;
  outputOrigin: number;
  outputPisCst: string;
  outputCofinsCst: string;
  outputTaxableUnit: string;
  version: number;
};

export function suggestFiscalClassification(
  evidence: FiscalEvidenceCandidate,
  rules: FiscalRuleCandidate[],
) {
  if (!evidence.ncm) return null;
  const matches = rules.filter(
    (rule) =>
      rule.status === 'APPROVED' &&
      rule.ncm === evidence.ncm &&
      (rule.cest === null || rule.cest === evidence.cest) &&
      (rule.inboundTaxCode === null || rule.inboundTaxCode === evidence.inboundTaxCode),
  );
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    return {
      status: 'BLOCKED' as const,
      blockedReason: 'Mais de uma regra fiscal aprovada corresponde à evidência.',
    };
  }

  const rule = matches[0]!;
  return {
    status: 'SUGGESTED' as const,
    profile: rule.profile,
    ncm: evidence.ncm,
    cest: evidence.cest,
    cfop: rule.outputCfop,
    origin: rule.outputOrigin,
    pisCst: rule.outputPisCst,
    cofinsCst: rule.outputCofinsCst,
    taxableUnit: rule.outputTaxableUnit,
    source: evidence.source,
    ruleVersion: `${rule.id}:${rule.version}`,
  };
}
