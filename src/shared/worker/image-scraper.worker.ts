import { Worker, Queue, UnrecoverableError } from 'bullmq';
import { prisma } from '../../database/prisma.js';
import { redis } from '../redis/redis.js';
import { isNonSupplementItem } from '../../modules/catalog/products/product-import.utils.js';
import { StorageService } from '../services/storage.service.js';

const SERPER_API_KEY = process.env.SERPER_API_KEY;

async function fetchOpenFoodFactsImageUrl(barcode?: string | null): Promise<string | null> {
  const cleanCode = barcode?.trim().replace(/\s+/g, '');
  if (!cleanCode) return null;
  try {
    const res = await fetch(
      `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(cleanCode)}.json`,
      {
        headers: { 'User-Agent': 'HavocSuplementos/1.0' },
        signal: AbortSignal.timeout(5000),
      },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      status?: number;
      product?: { image_front_url?: unknown; image_url?: unknown };
    };
    if (data.status !== 1 || !data.product) return null;
    const url =
      typeof data.product.image_front_url === 'string' && data.product.image_front_url
        ? data.product.image_front_url
        : typeof data.product.image_url === 'string' && data.product.image_url
          ? data.product.image_url
          : null;
    return url;
  } catch {
    return null;
  }
}

// Instancia o seu serviço de Storage (Cloudflare R2 / AWS S3)
const storageService = new StorageService();

// Exporta a fila para o ProductService poder adicionar itens nela
export const imageScraperQueue = new Queue('image-scraper-queue', {
  connection: redis as any,
  defaultJobOptions: {
    attempts: 4, // O sistema vai tentar baixar a foto 4 vezes antes de desistir
    backoff: {
      type: 'exponential',
      delay: 5000, // Tempo de espera entre as tentativas (5s, 10s, 20s...)
    },
    removeOnComplete: true, // Limpa o Redis para não pesar a memória
    removeOnFail: false, // Deixa o erro no Redis caso você queira debugar depois
  },
});

console.log('📸 [Worker] Inicializando Caçador de Imagens (Serper.dev)...');

export const imageScraperWorker = new Worker(
  'image-scraper-queue',
  async (job) => {
    const { productId, productName, barcode } = job.data as {
      productId: string;
      productName: string;
      barcode?: string | null;
    };

    try {
      const existingProduct = await prisma.product.findUnique({
        where: { id: productId },
        select: { id: true, deletedAt: true },
      });
      if (!existingProduct || existingProduct.deletedAt) {
        return;
      }

      const candidateUrls: string[] = [];

      // 1. Tenta primeiro gratuitamente no Open Food Facts se houver código de barras (economiza créditos Serper)
      const freeOffImageUrl = await fetchOpenFoodFactsImageUrl(barcode);
      if (freeOffImageUrl) {
        candidateUrls.push(freeOffImageUrl);
      }

      // 2. Fallback no Google Imagens via Serper.dev preservando indicação de embalagem (REFIL/SACHÊ/POTE)
      if (candidateUrls.length === 0) {
        const serperKey = process.env.SERPER_API_KEY?.trim() || SERPER_API_KEY;
        if (!serperKey) throw new UnrecoverableError('SERPER_API_KEY não configurada no .env');

        const searchQuery = isNonSupplementItem(productName)
          ? `${productName} produto fundo branco`
          : /\b(?:refil|sach[eê]|pote|c[aá]ps(?:ulas)?|comp(?:rimidos)?|barra|barrinha|wafer|cookie|ml)\b/i.test(
                productName,
              )
            ? `${productName} suplemento fundo branco`
            : `${productName} suplemento pote fundo branco`;

        const serperResponse = await fetch('https://google.serper.dev/images', {
          method: 'POST',
          headers: {
            'X-API-KEY': serperKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            q: searchQuery,
            gl: 'br',
            hl: 'pt',
            num: 5, // 🔥 Pede 5 opções para termos margem de erro
          }),
        });

        if (!serperResponse.ok) {
          if ([400, 401, 402, 403].includes(serperResponse.status)) {
            throw new UnrecoverableError(
              `Serper indisponível ou sem créditos (HTTP ${serperResponse.status}).`,
            );
          }
          throw new Error(`Falha na API do Serper (HTTP ${serperResponse.status}).`);
        }

        const serperData = (await serperResponse.json()) as {
          images?: Array<{ imageUrl?: string }>;
        };
        for (const img of serperData.images || []) {
          if (img.imageUrl) candidateUrls.push(img.imageUrl);
        }
      }

      if (candidateUrls.length === 0) {
        console.log(`[Scraper] ⚠️ Nenhuma imagem encontrada para: ${productName}`);
        return;
      }

      let bufferValido = null;
      let contentTypeValido = '';

      // 3. Loop de Segurança: Tenta baixar até encontrar um link que funcione
      for (const imageUrl of candidateUrls) {
        try {
          // Pula imagens em base64 nativas do google
          if (imageUrl.startsWith('data:')) continue;

          // Adiciona timeout para não travar o worker em sites lentos
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 6000);

          const imageResponse = await fetch(imageUrl, { signal: controller.signal });
          clearTimeout(timeoutId);

          if (!imageResponse.ok) continue; // Erro 403, 404, etc.

          // Valida se o arquivo baixado é realmente uma imagem e não um HTML de bloqueio
          const contentType = imageResponse.headers.get('content-type') || '';
          if (!contentType.startsWith('image/')) continue;

          const arrayBuffer = await imageResponse.arrayBuffer();
          bufferValido = Buffer.from(arrayBuffer);
          contentTypeValido = contentType;

          break; // Sucesso absoluto! Quebra o loop e segue o jogo.
        } catch {
          console.log(`[Scraper] Link falhou (${imageUrl}), tentando a próxima opção...`);
        }
      }

      if (!bufferValido) {
        console.log(`[Scraper] ❌ Todos os links falharam para: ${productName}`);
        return;
      }

      // 3. Faz o Upload com o arquivo 100% validado
      const mockFile = {
        toBuffer: async () => bufferValido,
        mimetype: contentTypeValido,
      };

      const uploadResult = await storageService.uploadFile('products', mockFile);

      // 4. Atualiza o banco
      await prisma.product.update({
        where: { id: productId },
        data: {
          imageUrl: uploadResult.url,
          imageKey: uploadResult.key,
        },
      });

      console.log(`[Scraper] ✅ Imagem blindada e salva no R2 para: ${productName}`);
    } catch (error) {
      console.error(`[Scraper] ❌ Erro crítico ao buscar imagem para ${productName}:`, error);
    }
  },
  {
    connection: redis as any,
    concurrency: 1,
    lockDuration: 60000,
    lockRenewTime: 20000,
  },
);
