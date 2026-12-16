export const makeUserRepository = ({ prisma }) => {
  const findByEmail = async (email) => {
    return prisma.user.findUnique({ where: { email } });
  };

  const findById = async (id) => {
    return prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        email: true,
        name: true,
        phone: true,
        role: true,
        isVerified: true,
        isMember: true,
        memberSince: true,
        memberExpiry: true,
        memberPeriodStart: true,
        createdAt: true,
        username: true,
        usernameChangedAt: true,
        avatarUrl: true,
        isSuspended: true,
        sellerActivatedAt: true,
        shippingCouriers: true,
      },
    });
  };

  const findByUsername = (username) => prisma.user.findUnique({ where: { username } });

  const create = async (data) => {
    return prisma.user.create({ data });
  };

  const findDetailById = async (id) => {
    return prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        email: true,
        name: true,
        phone: true,
        role: true,
        isMember: true,
        memberSince: true,
        memberExpiry: true,
        createdAt: true,
        username: true,
        avatarUrl: true,
        isSuspended: true,
        suspendedReason: true,
        sellerActivatedAt: true,
        purchases: {
          orderBy: { createdAt: 'desc' },
          take: 20,
          select: { id: true, code: true, status: true, total: true, createdAt: true },
        },
        addresses: {
          orderBy: { isDefault: 'desc' },
          select: { id: true, label: true, city: true, province: true, isDefault: true },
        },
        _count: { select: { purchases: true, sales: true, products: true } },
      },
    });
  };

  const findAll = async ({ search, page = 1, limit = 20 } = {}) => {
    const skip = (page - 1) * limit;
    const where = search
      ? {
          OR: [
            { name: { contains: search } },
            { email: { contains: search } },
            { phone: { contains: search } },
            { username: { contains: search.toLowerCase() } },
          ],
        }
      : {};
    const [users, total] = await Promise.all([
      prisma.user.findMany({
        where,
        skip,
        take: limit,
        select: {
          id: true,
          email: true,
          name: true,
          phone: true,
          role: true,
          isVerified: true,
          isMember: true,
          memberSince: true,
          memberExpiry: true,
          createdAt: true,
          username: true,
          isSuspended: true,
          sellerActivatedAt: true,
        },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.user.count({ where }),
    ]);
    return { users, total, page, limit };
  };

  const updateRole = async (id, role) => {
    return prisma.user.update({ where: { id }, data: { role } });
  };

  const updateMembership = async (id, data) => {
    return prisma.user.update({ where: { id }, data });
  };

  const findAllWithOrders = async () => {
    return prisma.user.findMany({
      where: { isMember: true },
      include: {
        purchases: {
          where: { status: 'COMPLETED' },
          select: { total: true, createdAt: true },
        },
      },
    });
  };

  const findExpiredMembers = async () => {
    return prisma.user.findMany({
      where: {
        isMember: true,
        memberExpiry: { lt: new Date() },
      },
      select: { id: true, memberSince: true, memberExpiry: true, createdAt: true },
    });
  };

  const findNonMembersWithOrders = async (startOfMonth) => {
    return prisma.user.findMany({
      where: {
        isMember: false,
        purchases: { some: { status: 'COMPLETED', createdAt: { gte: startOfMonth } } },
      },
      include: {
        purchases: {
          where: { status: 'COMPLETED', createdAt: { gte: startOfMonth } },
          select: { total: true },
        },
      },
    });
  };

  const findUsersWithOrders = async (startOfMonth) => {
    return prisma.user.findMany({
      where: {
        purchases: {
          some: {
            status: { in: ['PAID', 'ACCEPTED', 'SHIPPED', 'DELIVERED', 'COMPLETED'] },
            createdAt: { gte: startOfMonth },
          },
        },
      },
      select: {
        id: true, isMember: true, memberSince: true,
        purchases: {
          where: {
            status: { in: ['PAID', 'ACCEPTED', 'SHIPPED', 'DELIVERED', 'COMPLETED'] },
            createdAt: { gte: startOfMonth },
          },
          select: { total: true },
        },
      },
    });
  };

  const updatePhone = async (id, phone) => {
    return prisma.user.update({
      where: { id },
      data: { phone },
      select: { id: true, email: true, name: true, phone: true, role: true, isMember: true, memberSince: true, memberExpiry: true, createdAt: true },
    });
  };

  const updatePassword = async (id, hashedPassword) => {
    return prisma.user.update({ where: { id }, data: { password: hashedPassword } });
  };

  return {
    findByEmail,
    findById,
    findByUsername,
    findDetailById,
    create,
    findAll,
    updateRole,
    updateMembership,
    updatePhone,
    updatePassword,
    findAllWithOrders,
    findExpiredMembers,
    findNonMembersWithOrders,
    findUsersWithOrders,
    countAll: () => prisma.user.count({ where: { role: 'USER' } }),
  };
};
