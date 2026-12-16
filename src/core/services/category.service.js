import { BadRequestError, ConflictError, NotFoundError } from '../errors/http-errors.js';

const slugify = (s) => s.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');

/** Two-level category tree. Listings must use a leaf (a child, or a top level without children). */
export const makeCategoryService = ({ prisma }) => {
  const tree = async ({ includeInactive = false } = {}) => {
    const where = includeInactive ? {} : { isActive: true };
    const all = await prisma.category.findMany({
      where,
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      include: { _count: { select: { products: { where: { status: 'ACTIVE' } } } } },
    });
    const byParent = new Map();
    for (const c of all) {
      const key = c.parentId ?? 'root';
      if (!byParent.has(key)) byParent.set(key, []);
      byParent.get(key).push(c);
    }
    const shape = (c) => ({
      id: c.id, name: c.name, slug: c.slug, description: c.description, imageUrl: c.imageUrl,
      sortOrder: c.sortOrder, isActive: c.isActive, parentId: c.parentId, listingCount: c._count.products,
    });
    return (byParent.get('root') ?? []).map((top) => {
      const children = (byParent.get(top.id) ?? []).map(shape);
      return { ...shape(top), listingCount: top._count.products + children.reduce((s, c) => s + c.listingCount, 0), children };
    });
  };

  /** Ids to filter listings by: a top category matches all of its children. */
  const idsForFilter = async (idOrSlug) => {
    const cat = await prisma.category.findFirst({ where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] }, include: { children: { select: { id: true } } } });
    if (!cat) return [];
    return [cat.id, ...cat.children.map((c) => c.id)];
  };

  const assertLeaf = async (categoryId) => {
    const cat = await prisma.category.findUnique({ where: { id: categoryId }, include: { _count: { select: { children: { where: { isActive: true } } } } } });
    if (!cat || !cat.isActive) throw new BadRequestError('Choose a category.');
    if (cat._count.children > 0) throw new BadRequestError(`Choose a subcategory of ${cat.name}.`);
    return cat;
  };

  const create = async (data) => {
    if (data.parentId) {
      const parent = await prisma.category.findUnique({ where: { id: data.parentId } });
      if (!parent) throw new NotFoundError('Parent category not found');
      if (parent.parentId) throw new BadRequestError('Categories can only be two levels deep.');
    }
    const parentSlug = data.parentId ? (await prisma.category.findUnique({ where: { id: data.parentId } })).slug : null;
    const slug = parentSlug ? `${parentSlug}-${slugify(data.name)}` : slugify(data.name);
    if (await prisma.category.findUnique({ where: { slug } })) throw new ConflictError('A category with this name already exists here.');
    return prisma.category.create({ data: { ...data, slug } });
  };

  const update = async (id, data) => {
    const cat = await prisma.category.findUnique({ where: { id }, include: { _count: { select: { children: true } } } });
    if (!cat) throw new NotFoundError('Category not found');
    if (data.parentId !== undefined && data.parentId !== cat.parentId) {
      throw new BadRequestError('Moving categories is not supported — create a new one instead.');
    }
    return prisma.category.update({ where: { id }, data });
  };

  const remove = async (id) => {
    const cat = await prisma.category.findUnique({ where: { id }, include: { _count: { select: { children: true, products: true } } } });
    if (!cat) throw new NotFoundError('Category not found');
    if (cat._count.children || cat._count.products) {
      throw new BadRequestError('This category still has subcategories or listings. Hide it instead.');
    }
    await prisma.category.delete({ where: { id } });
    return { deleted: true };
  };

  return { tree, idsForFilter, assertLeaf, create, update, remove };
};
