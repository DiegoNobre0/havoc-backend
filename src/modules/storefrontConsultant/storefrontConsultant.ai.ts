import OpenAI from 'openai';
import { zodResponseFormat } from 'openai/helpers/zod';
import type { StorefrontConsultantMessageRole } from '@prisma/client';
import { logger } from '../../shared/logger.js';
import type { ConsultantCandidate } from './storefrontConsultant.catalog.js';
import type { ResearchedProductProfile } from './storefrontConsultant.research.js';
import { modelConsultantResponseSchema } from './storefrontConsultant.schemas.js';

type GeneratedAnswer = {
  content: string;
  recommendationKeys: string[];
};

type ConsultantHistoryMessage = { role: StorefrontConsultantMessageRole; content: string };

function plainText(content: string) {
  return content
    .replace(/<[^>]*>/g, '')
    .replace(/[*_`#]/g, '')
    .trim();
}

function isConservativeResponse(content: string) {
  const normalized = content
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  return ![
    'seguro para voce',
    'interacao medicamentosa',
    'dosagem',
    'dose recomendada',
    'tome ',
    'cura ',
    'trata ',
    'previne ',
  ].some((claim) => normalized.includes(claim));
}

function fallback(candidates: ConsultantCandidate[]): GeneratedAnswer {
  const available = candidates.filter((candidate) => candidate.available).slice(0, 3);
  if (available.length === 0) {
    return {
      content:
        'Não encontrei uma opção disponível no catálogo para esse pedido no momento. Me diga seu objetivo (massa, energia ou recuperação) para eu te indicar os melhores disponíveis.',
      recommendationKeys: [],
    };
  }

  const hasBestSellers = available.some((c) => c.isBestSeller);
  return {
    content: hasBestSellers
      ? 'Separei os campeões de venda disponíveis na loja que mais combinam com o que você procura. Clique em qualquer card abaixo para ver detalhes e adicionar ao carrinho.'
      : 'Separei estas opções disponíveis no catálogo que combinam com o que você procura. Clique em qualquer opção abaixo para ver os detalhes.',
    recommendationKeys: available.map((candidate) => `${candidate.type}:${candidate.id}`),
  };
}

export async function generateConsultantAnswer(
  content: string,
  candidates: ConsultantCandidate[],
  history: ConsultantHistoryMessage[],
  researchedProfiles: ReadonlyMap<string, ResearchedProductProfile> = new Map(),
  dietary?: { avoidsLactose: boolean; avoidsMilkProtein: boolean; prefersVegan: boolean },
): Promise<GeneratedAnswer> {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey || candidates.length === 0) return fallback(candidates);

  try {
    const openai = new OpenAI({ apiKey });
    const completion = await openai.chat.completions.parse({
      model: process.env.OPENAI_CONSULTANT_MODEL?.trim() || 'gpt-4o-mini',
      temperature: 0.2,
      messages: [
        {
          role: 'system',
          content:
            'Você é o vendedor especialista da Havoc Suplementos em pt-BR: prestativo, claro e consultivo. Tire dúvidas reais sobre suplementos (ex.: diferenças entre Whey Concentrado e Isolado, Whey Sem Lactose, Proteína da Carne, Albumina, Proteína Vegana, Creatina, Pré-treino, custo-benefício, ganho de massa, definição ou energia) e explique brevemente por que cada opção indicada faz sentido para o cliente, destacando quando for um dos mais vendidos da loja (isBestSeller: true). Quando houver restrições alimentares (intolerância à lactose, alergia à proteína do leite ou dieta vegana), explique claramente quais opções seguras estão disponíveis (ex.: Whey Sem Lactose vs Proteína da Carne / Albumina / Vegana) e recomende conferir o campo de alergênicos na página do produto. Responda em texto puro (sem Markdown, asteriscos ou listas com hífen) com 2 a 4 frases diretas. Não faça diagnóstico médico, promessa de cura, prescrição clínica ou afirmações sobre interação medicamentosa. Dados específicos de tabela nutricional ou ingredientes só podem ser citados se constarem em labelFacts ou researchedProfile. Escolha até 3 itens disponíveis entre os candidatos reais fornecidos.',
        },
        ...history.slice(-8).map((message) => ({
          role: message.role === 'USER' ? ('user' as const) : ('assistant' as const),
          content: message.content,
        })),
        {
          role: 'user',
          content: JSON.stringify({
            pedido: content,
            ...(dietary &&
            (dietary.avoidsLactose || dietary.avoidsMilkProtein || dietary.prefersVegan)
              ? { restricoesAlimentares: dietary }
              : {}),
            candidatos: candidates.map((candidate) => ({
              type: candidate.type,
              id: candidate.id,
              name: candidate.name,
              price: candidate.price,
              available: candidate.available,
              isBestSeller: Boolean(candidate.isBestSeller),
              categories: candidate.categories,
              description: candidate.description,
              ...(candidate.type === 'product' && candidate.labelFacts
                ? { labelFacts: candidate.labelFacts }
                : {}),
              ...(candidate.type === 'product' && researchedProfiles.has(candidate.id)
                ? { researchedProfile: researchedProfiles.get(candidate.id) }
                : {}),
            })),
          }),
        },
      ],
      response_format: zodResponseFormat(modelConsultantResponseSchema, 'consultant_response'),
    });
    const parsed = completion.choices[0]?.message.parsed;
    if (!parsed) return fallback(candidates);

    const candidateKeys = new Set(
      candidates
        .filter((candidate) => candidate.available)
        .map((candidate) => `${candidate.type}:${candidate.id}`),
    );
    const recommendationKeys = [
      ...new Set(
        parsed.recommendations
          .map(({ type, id }) => `${type}:${id}`)
          .filter((key) => candidateKeys.has(key)),
      ),
    ].slice(0, 3);

    const responseContent = plainText(parsed.content);
    if (!responseContent || !isConservativeResponse(responseContent)) return fallback(candidates);
    return { content: responseContent, recommendationKeys };
  } catch (error) {
    logger.warn({ err: error }, 'Storefront consultant OpenAI fallback used');
    return fallback(candidates);
  }
}
