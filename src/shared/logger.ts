import pino from 'pino';
import { env } from '../env/index.js'; // Lembre-se do .js no final dos imports em projetos ESM (module: NodeNext)

const sensitiveLogKeys = [
  'authorization',
  'Authorization',
  'cookie',
  'Cookie',
  'password',
  'passwordHash',
  'senha',
  'token',
  'tokens',
  'accessToken',
  'refreshToken',
  'authorizationToken',
  'bearerToken',
  'apiToken',
  'FISCAL_API_TOKEN',
  'reconciliationClaimToken',
  'idempotencyKey',
  'cancellationIdempotencyKey',
  'accessKey',
  'csc',
  'cscToken',
  'senha_certificado',
  'certificado',
  'senhaCertificado',
  'certificadoBase64',
  'certificado_base64',
  'certificate',
  'certificateBase64',
  'xml',
  'xmlBase64',
  'xml_base64',
  'pdf',
  'pdfBase64',
  'pdf_base64',
  'base64',
];
const redactionScopes = ['', '*.', '*.*.', '*.*.*.', '*.*.*.*.'];
const redactionPaths = sensitiveLogKeys.flatMap((key) =>
  redactionScopes.map((scope) => `${scope}${key}`),
);

export const logger = pino({
  level: env.NODE_ENV === 'dev' ? 'debug' : 'info',
  redact: { paths: redactionPaths, censor: '[REDACTED]' },
  // Se for 'dev', ele espalha (adiciona) a propriedade transport dentro do objeto.
  // Se não for, ele não faz nada (não adiciona a chave).
  ...(env.NODE_ENV === 'dev' && {
    transport: {
      target: 'pino-pretty',
      options: {
        colorize: true,
        translateTime: 'SYS:standard',
      },
    },
  }),
});
