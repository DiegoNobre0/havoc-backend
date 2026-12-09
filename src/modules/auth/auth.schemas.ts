import { z } from 'zod';

export const loginIdentifierSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9._@-]{3,80}$/, 'Informe um login válido (ex: havoc.adm).');

export const loginBodySchema = z.object({
  email: loginIdentifierSchema,
  password: z.string().min(1, 'A senha é obrigatória.'),
});

export const refreshTokenBodySchema = z.object({
  refreshToken: z.string().uuid('Refresh token inválido.'),
});

export type LoginBody = z.infer<typeof loginBodySchema>;
export type RefreshTokenBody = z.infer<typeof refreshTokenBodySchema>;
