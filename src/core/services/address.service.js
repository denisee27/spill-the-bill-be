import { NotFoundError, ForbiddenError, BadRequestError } from '../errors/http-errors.js';

/**
 * Users keep several addresses. One is the default delivery address and one
 * the default pickup (ship-from) address for selling; the first address saved
 * becomes both.
 */
export const makeAddressService = ({ prisma }) => {
  const listAddresses = (userId) =>
    prisma.address.findMany({ where: { userId }, orderBy: [{ isDefault: 'desc' }, { isDefaultPickup: 'desc' }, { id: 'asc' }] });

  const loadOwned = async (userId, addressId) => {
    const address = await prisma.address.findUnique({ where: { id: addressId } });
    if (!address) throw new NotFoundError('Address not found');
    if (address.userId !== userId) throw new ForbiddenError('Access denied');
    return address;
  };

  const createAddress = async (userId, data) =>
    prisma.$transaction(async (tx) => {
      const count = await tx.address.count({ where: { userId } });
      if (count >= 20) throw new BadRequestError('You can save up to 20 addresses.');
      const isDefault = data.isDefault || count === 0;
      const isDefaultPickup = data.isDefaultPickup || count === 0;
      if (isDefault) await tx.address.updateMany({ where: { userId }, data: { isDefault: false } });
      if (isDefaultPickup) await tx.address.updateMany({ where: { userId }, data: { isDefaultPickup: false } });
      return tx.address.create({ data: { ...data, userId, isDefault, isDefaultPickup } });
    });

  const updateAddress = async (userId, addressId, data) => {
    await loadOwned(userId, addressId);
    return prisma.$transaction(async (tx) => {
      if (data.isDefault) await tx.address.updateMany({ where: { userId }, data: { isDefault: false } });
      if (data.isDefaultPickup) await tx.address.updateMany({ where: { userId }, data: { isDefaultPickup: false } });
      // Defaults are moved, never simply switched off.
      const { isDefault, isDefaultPickup, ...rest } = data;
      return tx.address.update({
        where: { id: addressId },
        data: { ...rest, ...(isDefault ? { isDefault: true } : {}), ...(isDefaultPickup ? { isDefaultPickup: true } : {}) },
      });
    });
  };

  const deleteAddress = async (userId, addressId) => {
    const address = await loadOwned(userId, addressId);
    return prisma.$transaction(async (tx) => {
      await tx.address.delete({ where: { id: addressId } });
      // Hand the defaults to the oldest remaining address.
      const next = await tx.address.findFirst({ where: { userId }, orderBy: { id: 'asc' } });
      if (next && (address.isDefault || address.isDefaultPickup)) {
        await tx.address.update({
          where: { id: next.id },
          data: { ...(address.isDefault ? { isDefault: true } : {}), ...(address.isDefaultPickup ? { isDefaultPickup: true } : {}) },
        });
      }
      return { deleted: true };
    });
  };

  const setDefaultAddress = async (userId, addressId, kind = 'delivery') => {
    await loadOwned(userId, addressId);
    const field = kind === 'pickup' ? 'isDefaultPickup' : 'isDefault';
    await prisma.$transaction([
      prisma.address.updateMany({ where: { userId }, data: { [field]: false } }),
      prisma.address.update({ where: { id: addressId }, data: { [field]: true } }),
    ]);
    return prisma.address.findUnique({ where: { id: addressId } });
  };

  return { listAddresses, createAddress, updateAddress, deleteAddress, setDefaultAddress };
};
