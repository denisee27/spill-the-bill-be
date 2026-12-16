import { Router } from 'express';
import { validate } from '../../middleware/validate.js';
import { requireAuth } from '../../middleware/require-auth.js';
import { createAddressSchema, updateAddressSchema } from './address.validator.js';
import { h } from '../../shared/handler.js';


export const makeAddressRouter = (container) => {
  const router = Router();
  const addressService = container.resolve('addressService');

  router.use(requireAuth);
  router.get('/', h(async (req) => ({ data: await addressService.listAddresses(req.user.id) })));
  router.post('/', validate(createAddressSchema), h(async (req) => ({ status: 201, data: await addressService.createAddress(req.user.id, req.body) })));
  router.patch('/:id', validate(updateAddressSchema), h(async (req) => ({ data: await addressService.updateAddress(req.user.id, req.params.id, req.body) })));
  router.delete('/:id', h(async (req) => ({ data: await addressService.deleteAddress(req.user.id, req.params.id) })));
  router.patch('/:id/default', h(async (req) => ({ data: await addressService.setDefaultAddress(req.user.id, req.params.id, req.query.kind === 'pickup' ? 'pickup' : 'delivery') })));

  return router;
};
