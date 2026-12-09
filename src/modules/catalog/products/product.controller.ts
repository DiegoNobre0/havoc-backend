import { FastifyRequest, FastifyReply } from 'fastify';
import { ProductService } from './product.service.js';
import { StorageService } from '../../../shared/services/storage.service.js';
import {
  createProductSchema,
  fiscalClassificationSchema,
  lookupBarcodeSchema,
  updateProductSchema,
} from '../catalog.schemas.js';
import z from 'zod';
import { ProductFactsService } from '../productFacts/product-facts.service.js';
import { ProductBarcodeLookupService } from './product-barcode-lookup.service.js';
import type { SyncProductLabelInput } from '../productFacts/product-facts.schemas.js';
import { AppError } from '../../../shared/errors/AppError.js';

type CreateProductBody = z.infer<typeof createProductSchema>;
type UpdateProductBody = z.infer<typeof updateProductSchema>;
type FiscalClassificationBody = z.infer<typeof fiscalClassificationSchema>;
type LookupBarcodeBody = z.infer<typeof lookupBarcodeSchema>;

export class ProductController {
  private service = new ProductService();
  private storage = new StorageService();
  private factsService = new ProductFactsService();
  private barcodeLookup = new ProductBarcodeLookupService();

  private mapBodyToProductData(body: CreateProductBody | UpdateProductBody) {
    const { stock_qty, category_ids, ...rest } = body;
    return {
      ...rest,
      ...(stock_qty !== undefined && { stock: stock_qty }),
      ...(category_ids !== undefined && { categoryIds: category_ids }),
    };
  }

  async list(request: FastifyRequest<{ Querystring: any }>, reply: FastifyReply) {
    const { page = 1, limit = 10, search, categoryId, isActive, lowStock }: any = request.query;

    let parsedIsActive;
    if (isActive === 'true') parsedIsActive = true;
    else if (isActive === 'false') parsedIsActive = false;
    let parsedLowStock;
    if (lowStock === 'true') parsedLowStock = true;
    else if (lowStock === 'false') parsedLowStock = false;

    const data = await this.service.findMany(
      Number(page),
      Number(limit),
      search,
      categoryId,
      parsedIsActive,
      parsedLowStock,
    );

    return reply.send(data);
  }

  async create(request: FastifyRequest<{ Body: CreateProductBody }>, reply: FastifyReply) {
    const data = this.mapBodyToProductData(request.body);
    const product = await this.service.create(data, request.user.sub);
    return reply.status(201).send(product);
  }

  async resolve(request: FastifyRequest<{ Params: { code: string } }>, reply: FastifyReply) {
    return reply.send(await this.service.resolve(request.params.code));
  }

  async lookupBarcode(request: FastifyRequest<{ Body: LookupBarcodeBody }>, reply: FastifyReply) {
    return reply.send(await this.barcodeLookup.lookup(request.body.code));
  }

  async detail(request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) {
    const product = await this.service.findOne(request.params.id);
    if (!product) throw new AppError('Produto não encontrado.', 404);
    return reply.send(product);
  }

  async labelFacts(request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) {
    return reply.send(await this.factsService.getByProductId(request.params.id));
  }

  async syncLabel(
    request: FastifyRequest<{ Params: { id: string }; Body: SyncProductLabelInput }>,
    reply: FastifyReply,
  ) {
    return reply.send(await this.factsService.sync(request.params.id, request.body));
  }

  async update(
    request: FastifyRequest<{ Params: { id: string }; Body: UpdateProductBody }>,
    reply: FastifyReply,
  ) {
    const { id } = request.params;
    const data = this.mapBodyToProductData(request.body);
    const product = await this.service.update(id, data);
    return reply.send(product);
  }

  async classifyFiscal(
    request: FastifyRequest<{ Params: { id: string }; Body: FiscalClassificationBody }>,
    reply: FastifyReply,
  ) {
    return reply.send(
      await this.service.classifyFiscal(request.params.id, request.body, request.user.sub),
    );
  }

  async remove(request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) {
    await this.service.softDelete(request.params.id);
    return reply.status(204).send();
  }

  async importPDF(request: FastifyRequest, reply: FastifyReply) {
    try {
      const data = await request.file();

      if (!data) {
        return reply
          .status(400)
          .send({ message: 'Nenhum arquivo de inventário (PDF ou HTML) enviado.' });
      }

      const buffer = await data.toBuffer();

      const result = await this.service.importFromPDF(buffer);

      return reply.send({
        message: 'Inventário processado com sucesso!',
        resumo: result,
      });
    } catch (error) {
      console.error(error);
      return reply.status(500).send({ message: 'Erro interno ao processar o inventário.' });
    }
  }

  async uploadImage(request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) {
    const file = await request.file();
    if (!file) return reply.status(400).send({ error: 'Arquivo ausente' });

    try {
      const { url, key } = await this.storage.uploadFile('products', file);

      await this.service.update(request.params.id, {
        imageUrl: url,
        imageKey: key,
      });

      return reply.send({ url });
    } catch (error) {
      return reply.status(500).send({ error: 'Erro no storage' });
    }
  }

  async toggleStatus(
    request: FastifyRequest<{ Params: { id: string }; Body: { isActive: boolean } }>,
    reply: FastifyReply,
  ) {
    const { isActive } = request.body;
    const data = await this.service.toggleStatus(request.params.id, isActive);
    return reply.send(data);
  }
}
