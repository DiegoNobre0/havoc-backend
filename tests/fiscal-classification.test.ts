import assert from 'node:assert/strict';
import test from 'node:test';
import {
  suggestFiscalClassification,
  type FiscalRuleCandidate,
} from '../src/modules/fiscal/fiscal-classification.utils.js';

const approvedRule: FiscalRuleCandidate = {
  id: 'rule-500',
  status: 'APPROVED',
  ncm: '21069030',
  cest: '2806100',
  inboundTaxCode: '060',
  profile: 'CSOSN_500',
  outputCfop: '5405',
  outputOrigin: 0,
  outputPisCst: '49',
  outputCofinsCst: '49',
  outputTaxableUnit: 'UN',
  version: 3,
};

test('creates only a suggestion from DFe evidence and an approved exact rule', () => {
  assert.deepEqual(
    suggestFiscalClassification(
      {
        source: 'DFE_XML',
        ncm: '21069030',
        cest: '2806100',
        inboundTaxCode: '060',
      },
      [{ ...approvedRule }, { ...approvedRule, id: 'draft', status: 'DRAFT' }],
    ),
    {
      status: 'SUGGESTED',
      profile: 'CSOSN_500',
      ncm: '21069030',
      cest: '2806100',
      cfop: '5405',
      origin: 0,
      pisCst: '49',
      cofinsCst: '49',
      taxableUnit: 'UN',
      source: 'DFE_XML',
      ruleVersion: 'rule-500:3',
    },
  );
});

test('does not infer taxation without an approved exact rule', () => {
  assert.equal(
    suggestFiscalClassification(
      { source: 'GTIN', ncm: '21069030', cest: null, inboundTaxCode: null },
      [{ ...approvedRule, status: 'DRAFT' }],
    ),
    null,
  );
});

test('blocks an ambiguous match instead of choosing a tax profile', () => {
  const evidence = {
    source: 'DFE_XML' as const,
    ncm: '21069030',
    cest: '2806100',
    inboundTaxCode: '060',
  };
  assert.deepEqual(
    suggestFiscalClassification(evidence, [approvedRule, { ...approvedRule, id: 'b' }]),
    {
      status: 'BLOCKED',
      blockedReason: 'Mais de uma regra fiscal aprovada corresponde à evidência.',
    },
  );
});
