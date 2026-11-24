import axios from 'axios';
import { env } from '../../env/index.js';
import { AppError } from '../../shared/errors/AppError.js';

function fiscalBaseUrl() {
  if (!env.FISCAL_API_URL || !env.FISCAL_API_TOKEN) {
    throw new AppError('Integração fiscal não configurada no servidor.', 503);
  }
  const configured = new URL(env.FISCAL_API_URL);
  if (env.NODE_ENV === 'production' && configured.protocol !== 'https:') {
    throw new AppError('A API fiscal deve usar HTTPS em produção.', 503);
  }
  configured.hash = '';
  configured.search = '';
  configured.pathname = `${configured.pathname.replace(/\/$/, '')}/`;
  return configured.toString();
}

export function getFiscalClient() {
  return axios.create({
    baseURL: fiscalBaseUrl(),
    timeout: 60_000,
    maxContentLength: 20 * 1024 * 1024,
    maxBodyLength: 10 * 1024 * 1024,
    maxRedirects: 0,
    headers: { Authorization: `Bearer ${env.FISCAL_API_TOKEN!}`, Accept: 'application/json' },
  });
}
