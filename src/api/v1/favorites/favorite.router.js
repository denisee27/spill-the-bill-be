import { Router } from 'express';
import { requireAuth } from '../../middleware/require-auth.js';
import { validateUUIDParam } from '../../middleware/validate-uuid.js';
import { NotFoundError } from '../../../core/errors/http-errors.js';
import { h } from '../../shared/handler.js';

export const makeFavoriteRouter = (container) => {
  const router = Router();
  const prisma = container.resolve('prisma');
  const listingService = container.resolve('listingService');

  router.use(requireAuth);
  router.get('/', h(async (req) => {
    const favs = await prisma.favorite.findMany({ where: { userId: req.user.id }, orderBy: { createdAt: 'desc' }, take: 200, include: { product: { include: listingService.CARD_INCLUDE } } });
    return listingService.toCards(favs.map((f) => f.product).filter((p) => p.status !== 'REMOVED'));
  }));
  router.get('/ids', h(async (req) => (await prisma.favorite.findMany({ where: { userId: req.user.id }, select: { productId: true } })).map((f) => f.productId)));
  router.post('/:productId/toggle', validateUUIDParam('productId'), h(async (req) => {
    const { productId } = req.params;
    const where = { userId_productId: { userId: req.user.id, productId } };
    const existing = await prisma.favorite.findUnique({ where });
    if (existing) {
      await prisma.favorite.delete({ where });
      return { favorited: false };
    }
    const product = await prisma.product.findUnique({ where: { id: productId }, select: { id: true } });
    if (!product) throw new NotFoundError('Item not found');
    await prisma.favorite.create({ data: { userId: req.user.id, productId } });
    return { favorited: true };
  }));
  return router;
};
