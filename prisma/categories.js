// Marketplace category tree (docs/marketplace-plan.md §3). Slugs are stable ids — never rename them.
export const CATEGORY_TREE = [
  { name: "Women's Fashion", slug: 'women', children: ['Tops', 'Dresses', 'Outerwear', 'Bottoms', 'Bags', 'Shoes', 'Accessories'] },
  { name: "Men's Fashion", slug: 'men', children: ['Tops', 'Outerwear', 'Bottoms', 'Shoes', 'Bags', 'Accessories'] },
  { name: 'Kids & Baby', slug: 'kids', children: ['Clothing', 'Toys', 'Baby Gear'] },
  { name: 'Watches & Jewelry', slug: 'watches-jewelry', children: [] },
  { name: 'Beauty & Fragrance', slug: 'beauty', description: 'Unused or sealed items only.', children: [] },
  { name: 'Electronics', slug: 'electronics', children: ['Phones', 'Laptops & Tablets', 'Cameras', 'Audio', 'Gaming'] },
  { name: 'Home & Living', slug: 'home', children: ['Furniture', 'Decor', 'Kitchen'] },
  { name: 'Hobbies & Collectibles', slug: 'hobbies', children: ['Books', 'Music & Vinyl', 'Figures & Toys', 'Trading Cards'] },
  { name: 'Sports & Outdoors', slug: 'sports', children: [] },
  { name: 'Others', slug: 'others', children: [] },
];

const slugPart = (s) => s.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');

/** Upsert the whole tree; returns the number of categories. Safe to run repeatedly. */
export async function seedCategories(prisma) {
  let count = 0;
  for (const [i, top] of CATEGORY_TREE.entries()) {
    const parent = await prisma.category.upsert({
      where: { slug: top.slug },
      update: { name: top.name, sortOrder: i, parentId: null, description: top.description ?? null },
      create: { name: top.name, slug: top.slug, sortOrder: i, description: top.description ?? null },
    });
    count += 1;
    for (const [j, name] of top.children.entries()) {
      const slug = `${top.slug}-${slugPart(name)}`;
      await prisma.category.upsert({
        where: { slug },
        update: { name, sortOrder: j, parentId: parent.id },
        create: { name, slug, sortOrder: j, parentId: parent.id },
      });
      count += 1;
    }
  }
  return count;
}
