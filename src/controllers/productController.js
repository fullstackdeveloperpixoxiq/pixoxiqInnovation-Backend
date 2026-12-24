import Product from '../models/Product.js';
import asyncHandler from '../utils/asyncHandler.js';
import crudFactory from './crudFactory.js';

const crud = crudFactory(Product, {
  name: 'Product',
  fields: ['name', 'sku', 'description', 'price', 'warranty', 'isActive', 'order'],
  searchFields: ['name', 'sku', 'description'],
  filterFields: ['isActive'],
  defaultSort: 'order',
});

// Active products for the sales enquiry dropdown (sales users, admins and superadmins)
const listForSales = asyncHandler(async (req, res) => {
  const items = await Product.find({ isActive: true }).sort('order name').select('name sku description price warranty');
  res.json({ success: true, data: items });
});

export default { ...crud, listForSales };
