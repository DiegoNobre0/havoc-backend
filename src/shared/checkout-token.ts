import crypto from 'node:crypto';
import { env } from '../env/index.js';

export function createCheckoutToken(orderId: string, secret = env.JWT_SECRET): string {
  const payload = Buffer.from(
    JSON.stringify({ orderId, expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000 }),
  ).toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

export function isValidCheckoutToken(
  orderId: string,
  token: string,
  secret = env.JWT_SECRET,
): boolean {
  const [payload, providedSignature, extra] = token.split('.');
  if (!payload || !providedSignature || extra) return false;
  let tokenPayload: { orderId?: string; expiresAt?: number };
  try {
    tokenPayload = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      orderId?: string;
      expiresAt?: number;
    };
  } catch {
    return false;
  }
  if (
    tokenPayload.orderId !== orderId ||
    typeof tokenPayload.expiresAt !== 'number' ||
    tokenPayload.expiresAt < Date.now()
  ) {
    return false;
  }
  const expectedSignature = crypto.createHmac('sha256', secret).update(payload).digest();
  const providedBuffer = Buffer.from(providedSignature, 'base64url');
  return (
    providedBuffer.length === expectedSignature.length &&
    crypto.timingSafeEqual(providedBuffer, expectedSignature)
  );
}
