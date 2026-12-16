import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { seedCategories } from './categories.js';

const prisma = new PrismaClient();

// Idempotent: safe to run on a database that already has users and data.
async function main() {
  console.log('Seeding database...');

  const categories = await seedCategories(prisma);
  console.log(`Categories: ${categories}`);

  await prisma.platformSetting.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
  await prisma.memberSetting.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
  await prisma.whatsappSetting.upsert({
    where: { id: 1 },
    update: {},
    create: { id: 1, phoneNumber: '', defaultMessage: 'Hi Spill the Bill! I have a question.', isActive: false },
  });

  const admin = await prisma.user.findFirst({ where: { role: 'ADMIN' } });
  if (!admin) {
    const password = process.env.SEED_ADMIN_PASSWORD;
    if (!password) {
      console.log('No admin yet — set SEED_ADMIN_PASSWORD (and optionally SEED_ADMIN_EMAIL) and re-run to create one.');
    } else {
      const email = process.env.SEED_ADMIN_EMAIL || 'spillthebillteam@gmail.com';
      await prisma.user.create({
        data: {
          email,
          username: 'spillthebill',
          password: await bcrypt.hash(password, 12),
          name: 'Spill the Bill',
          role: 'ADMIN',
          isVerified: true,
        },
      });
      console.log(`Created superadmin ${email}`);
    }
  }

  console.log('Seeding complete');
}

main()
  .catch((e) => {
    console.error('Seed error:', e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
