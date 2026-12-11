import axios from 'axios';
import { logger } from '../logger.js';

export type WebOrganicResult = {
  link: string;
  title: string;
  snippet: string;
};

type SerperOrganicResult = { link?: unknown; title?: unknown; snippet?: unknown };
type SerperImageResult = { imageUrl?: unknown };

const SERPER_COOLDOWN_MS = 30 * 60 * 1000;
let serperCooldownUntil = 0;

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
};

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function stripTags(value: string): string {
  return decodeHtmlEntities(value.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function isAdOrTrackingUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (host.includes('duckduckgo.com') && parsed.pathname.startsWith('/y.js')) return true;
    if (host.includes('bing.com') && parsed.pathname.startsWith('/aclick')) return true;
    if (host.includes('googleadservices.com') || host.includes('doubleclick.net')) return true;
    return false;
  } catch {
    return true;
  }
}

export function parseDuckDuckGoHtmlResults(html: string, limit = 6): WebOrganicResult[] {
  const results: WebOrganicResult[] = [];
  const seen = new Set<string>();
  const blocks = html.split(/class=["']result\s+results_links/i).slice(1);

  for (const block of blocks) {
    const anchorMatch = block.match(
      /class=["']result__a["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i,
    );
    if (!anchorMatch) continue;

    let href = decodeHtmlEntities(anchorMatch[1] ?? '');
    const uddgMatch = href.match(/[?&]uddg=([^&]+)/);
    if (uddgMatch?.[1]) {
      try {
        href = decodeURIComponent(uddgMatch[1]);
      } catch {
        // Keep raw href if decodeURIComponent fails.
      }
    }
    if (!/^https?:\/\//i.test(href) || isAdOrTrackingUrl(href) || seen.has(href)) continue;

    const title = stripTags(anchorMatch[2] ?? '');
    const snippetMatch = block.match(
      /class=["']result__snippet["'][^>]*>([\s\S]*?)<\/(?:a|div|span)>/i,
    );
    const snippet = stripTags(snippetMatch?.[1] ?? '');
    if (!title) continue;

    seen.add(href);
    results.push({ link: href, title, snippet });
    if (results.length >= limit) break;
  }

  return results;
}

function decodeBingTrackingUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.hostname.toLowerCase().includes('bing.com')) return rawUrl;
    const uParam = parsed.searchParams.get('u');
    if (uParam && uParam.startsWith('a1')) {
      const decoded = Buffer.from(uParam.slice(2), 'base64url').toString('utf8');
      if (/^https?:\/\//i.test(decoded)) return decoded;
    }
  } catch {
    // Keep original URL if parsing fails.
  }
  return rawUrl;
}

export function parseBingHtmlResults(html: string, limit = 6): WebOrganicResult[] {
  const results: WebOrganicResult[] = [];
  const seen = new Set<string>();
  const blocks = html.split(/<li\s+class=["'][^"']*b_algo[^"']*["']/i).slice(1);

  for (const block of blocks) {
    const anchorMatch = block.match(
      /<h2[^>]*>[\s\S]*?<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i,
    );
    if (!anchorMatch) continue;
    const rawHref = decodeHtmlEntities(anchorMatch[1] ?? '');
    const href = decodeBingTrackingUrl(rawHref);
    if (!/^https?:\/\//i.test(href) || isAdOrTrackingUrl(href) || seen.has(href)) continue;

    const title = stripTags(anchorMatch[2] ?? '');
    const snippetMatch = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    const snippet = stripTags(snippetMatch?.[1] ?? '');
    if (!title) continue;

    seen.add(href);
    results.push({ link: href, title, snippet });
    if (results.length >= limit) break;
  }

  return results;
}

async function searchDuckDuckGo(query: string, limit: number): Promise<WebOrganicResult[]> {
  try {
    const response = await axios.get<string>(
      `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
      {
        timeout: 8_000,
        headers: BROWSER_HEADERS,
      },
    );
    return parseDuckDuckGoHtmlResults(String(response.data ?? ''), limit);
  } catch (error) {
    logger.debug({ err: error, query }, 'DuckDuckGo HTML search failed');
    return [];
  }
}

async function searchBing(query: string, limit: number): Promise<WebOrganicResult[]> {
  try {
    const response = await axios.get<string>(
      `https://www.bing.com/search?q=${encodeURIComponent(query)}&cc=BR&setlang=pt-BR`,
      {
        timeout: 8_000,
        headers: BROWSER_HEADERS,
      },
    );
    return parseBingHtmlResults(String(response.data ?? ''), limit);
  } catch (error) {
    logger.debug({ err: error, query }, 'Bing HTML search failed');
    return [];
  }
}

export async function searchWebOrganic(
  query: string,
  options?: { limit?: number },
): Promise<WebOrganicResult[]> {
  const cleanQuery = query.trim();
  if (!cleanQuery) return [];
  const limit = Math.max(1, Math.min(10, options?.limit ?? 6));

  const serperKey = process.env.SERPER_API_KEY?.trim();
  if (serperKey && Date.now() >= serperCooldownUntil) {
    try {
      const response = await axios.post<{ organic?: SerperOrganicResult[] }>(
        'https://google.serper.dev/search',
        { q: cleanQuery, gl: 'br', hl: 'pt-br', num: limit },
        {
          timeout: 8_000,
          headers: { 'X-API-KEY': serperKey, 'Content-Type': 'application/json' },
        },
      );
      const serperResults = (response.data.organic ?? [])
        .filter(
          (item): item is WebOrganicResult =>
            typeof item.link === 'string' &&
            typeof item.title === 'string' &&
            typeof item.snippet === 'string',
        )
        .slice(0, limit);
      if (serperResults.length > 0) return serperResults;
    } catch (error) {
      const status = axios.isAxiosError(error) ? error.response?.status : undefined;
      if (!status || [400, 401, 402, 403, 429].includes(status)) {
        serperCooldownUntil = Date.now() + SERPER_COOLDOWN_MS;
      }
      logger.warn(
        { status, query: cleanQuery },
        'Serper search unavailable, falling back to free web search',
      );
    }
  }

  const ddgResults = await searchDuckDuckGo(cleanQuery, limit);
  if (ddgResults.length > 0) return ddgResults;

  return searchBing(cleanQuery, limit);
}

export async function searchWebImages(
  query: string,
  options?: { limit?: number },
): Promise<string[]> {
  const cleanQuery = query.trim();
  if (!cleanQuery) return [];
  const limit = Math.max(1, Math.min(10, options?.limit ?? 5));

  const serperKey = process.env.SERPER_API_KEY?.trim();
  if (serperKey && Date.now() >= serperCooldownUntil) {
    try {
      const response = await axios.post<{ images?: SerperImageResult[] }>(
        'https://google.serper.dev/images',
        { q: cleanQuery, gl: 'br', hl: 'pt-br', num: limit },
        {
          timeout: 6_000,
          headers: { 'X-API-KEY': serperKey, 'Content-Type': 'application/json' },
        },
      );
      const urls = (response.data.images ?? [])
        .map((img) => (typeof img.imageUrl === 'string' ? img.imageUrl : ''))
        .filter((url) => /^https?:\/\//i.test(url))
        .slice(0, limit);
      if (urls.length > 0) return urls;
    } catch (error) {
      const status = axios.isAxiosError(error) ? error.response?.status : undefined;
      if (!status || [400, 401, 402, 403, 429].includes(status)) {
        serperCooldownUntil = Date.now() + SERPER_COOLDOWN_MS;
      }
    }
  }

  try {
    const response = await axios.get<string>(
      `https://www.bing.com/images/search?q=${encodeURIComponent(cleanQuery)}&first=1`,
      {
        timeout: 6_000,
        headers: BROWSER_HEADERS,
      },
    );
    const html = String(response.data ?? '');
    const urls = [...html.matchAll(/murl&quot;:&quot;(https?:\/\/[^&]+?)&quot;/g)]
      .map((match) => match[1] ?? '')
      .filter((url) => url && !/\.(?:svg|gif)(?:$|\?)/i.test(url));
    return [...new Set(urls)].slice(0, limit);
  } catch (error) {
    logger.debug({ err: error, query: cleanQuery }, 'Bing image search fallback failed');
    return [];
  }
}
