import type { FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { AppError } from '../../shared/errors/AppError.js';

const MAX_CERTIFICATE_BYTES = 5 * 1024 * 1024;
const certificateFields = new Set(['certificado', 'certificate', 'arquivo_certificado']);
const exactValueFields = new Set(['certificado_senha', 'csc_token', 'csc_token_homologacao']);

export type FiscalSettingsMultipart = {
  environment: 'HOMOLOGACAO' | 'PRODUCAO';
  fields: Map<string, string>;
  certificate?: { fieldname: string; filename: string; mimetype: string; buffer: Buffer };
};

function appendHashPart(hash: ReturnType<typeof createHash>, name: string, value: string) {
  hash.update(`${Buffer.byteLength(name)}:${name}${Buffer.byteLength(value)}:${value}`);
}

export function buildFiscalCompanyVersionIdempotencyKey(
  sourceExternalCompanyId: string,
  input: FiscalSettingsMultipart,
) {
  const hash = createHash('sha256');
  appendHashPart(hash, 'sourceExternalCompanyId', sourceExternalCompanyId);
  appendHashPart(hash, 'environment', input.environment);
  for (const [name, value] of [...input.fields.entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    appendHashPart(hash, `field:${name}`, value);
  }
  appendHashPart(
    hash,
    'certificateSha256',
    input.certificate
      ? createHash('sha256').update(input.certificate.buffer).digest('hex')
      : 'none',
  );
  return `fiscal-company-version:${hash.digest('hex')}`;
}

export async function parseFiscalSettingsMultipart(
  request: FastifyRequest,
): Promise<FiscalSettingsMultipart> {
  if (!request.isMultipart()) throw new AppError('Envie os dados como multipart/form-data.', 400);
  const fields = new Map<string, string>();
  let certificate: FiscalSettingsMultipart['certificate'];
  try {
    const parts = request.parts({
      limits: {
        fileSize: MAX_CERTIFICATE_BYTES,
        files: 1,
        fields: 50,
        parts: 51,
        fieldSize: 20_000,
      },
    });
    for await (const part of parts) {
      if (part.type === 'field') {
        if (fields.has(part.fieldname))
          throw new AppError(`Campo duplicado: ${part.fieldname}.`, 400);
        if (typeof part.value !== 'string')
          throw new AppError(`Campo inválido: ${part.fieldname}.`, 400);
        fields.set(
          part.fieldname,
          exactValueFields.has(part.fieldname) ? part.value : part.value.trim(),
        );
        continue;
      }
      if (!certificateFields.has(part.fieldname) || certificate) {
        part.file.resume();
        throw new AppError('Envie somente um certificado no campo certificado.', 400);
      }
      const extension = part.filename.toLowerCase().match(/\.(pfx|p12)$/)?.[1];
      if (!extension) {
        part.file.resume();
        throw new AppError('O certificado deve ter extensão .pfx ou .p12.', 422);
      }
      const buffer = await part.toBuffer();
      if (part.file.truncated) throw new AppError('O certificado deve ter no máximo 5 MB.', 413);
      if (buffer.length === 0) throw new AppError('O certificado está vazio.', 422);
      certificate = {
        fieldname: part.fieldname,
        filename: part.filename,
        mimetype: part.mimetype,
        buffer,
      };
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    const errors = request.server.multipartErrors;
    if (
      error instanceof errors.RequestFileTooLargeError ||
      error instanceof errors.FilesLimitError ||
      error instanceof errors.PartsLimitError ||
      error instanceof errors.FieldsLimitError
    ) {
      throw new AppError('Multipart excede os limites permitidos.', 413);
    }
    throw new AppError('Multipart inválido ou incompleto.', 400);
  }

  const rawEnvironment = (fields.get('ambiente') ?? fields.get('environment'))?.toUpperCase();
  const environment =
    rawEnvironment === '2' || rawEnvironment === 'HOMOLOGACAO'
      ? 'HOMOLOGACAO'
      : rawEnvironment === '1' || rawEnvironment === 'PRODUCAO'
        ? 'PRODUCAO'
        : null;
  if (!environment) {
    throw new AppError('Ambiente deve ser 1/PRODUCAO ou 2/HOMOLOGACAO.', 422);
  }
  fields.set('ambiente', environment === 'HOMOLOGACAO' ? '2' : '1');
  if (environment === 'HOMOLOGACAO') {
    if (fields.has('csc_id')) {
      fields.set('csc_id_homologacao', fields.get('csc_id')!);
      fields.delete('csc_id');
    }
    if (fields.has('csc_token')) {
      fields.set('csc_token_homologacao', fields.get('csc_token')!);
      fields.delete('csc_token');
    }
  }
  fields.delete('environment');
  fields.delete('externalCompanyId');
  fields.delete('id');
  if (certificate) certificate.fieldname = 'certificado';
  return { environment, fields, ...(certificate ? { certificate } : {}) };
}

export function toFiscalFormData(input: FiscalSettingsMultipart) {
  const form = new FormData();
  for (const [key, value] of input.fields) form.append(key, value);
  if (input.certificate) {
    const bytes = new Uint8Array(input.certificate.buffer);
    form.append(
      input.certificate.fieldname,
      new Blob([bytes], { type: input.certificate.mimetype || 'application/octet-stream' }),
      input.certificate.filename,
    );
  }
  return form;
}
