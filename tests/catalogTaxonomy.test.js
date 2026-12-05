const test = require('node:test')
const assert = require('node:assert/strict')
const {
  canonicalizeProductType,
  getProductTypes,
  isCosmeticsCategory,
  isValidProductType
} = require('../utils/catalogTaxonomy')

test('haircare taxonomy normalises a conditioner alias for catalogue navigation', () => {
  assert.equal(canonicalizeProductType('Haircare', 'conditioners'), 'Conditioner')
  assert.equal(isValidProductType('Haircare', 'Conditioner'), true)
  assert.equal(isValidProductType('Skincare', 'Conditioner'), false)
})

test('catalogue types remain scoped to their selected category', () => {
  assert.ok(getProductTypes('Haircare').includes('Conditioner'))
  assert.ok(getProductTypes('Tools & Accessories').includes('Brush'))
  assert.ok(getProductTypes('Tools & Accessories').includes('Comb'))
  assert.equal(canonicalizeProductType('Tools & Accessories', 'brushes'), 'Brush')
  assert.equal(canonicalizeProductType('Tools & Accessories', 'combs'), 'Comb')
  assert.equal(getProductTypes('Unknown category').length, 0)
})

test('cosmetic evidence rules exclude non-cosmetic product categories', () => {
  assert.equal(isCosmeticsCategory('Skincare'), true)
  assert.equal(isCosmeticsCategory('Tools & Accessories'), false)
})

test('jewellery uses finished product types and material filters scoped to the category', async t => {
  const express = require('express')
  const Product = require('../models/product')
  const router = require('../routes/productRoutes')
  const { getJewelleryMaterialFilter } = require('../utils/catalogTaxonomy')
  assert.equal(isValidProductType('Jewellery', 'Bangle'), true)
  assert.equal(isValidProductType('Jewellery', 'Loose gemstone'), false)
  assert.equal(isCosmeticsCategory('Jewellery'), false)
  assert.ok(Product.schema.path('category').enumValues.includes('Jewellery'))
  assert.deepEqual(getJewelleryMaterialFilter('diamond'), ['natural-diamond', 'lab-grown-diamond'])
  assert.deepEqual(getJewelleryMaterialFilter('solid-gold'), ['solid-gold'])

  let tracked
  t.mock.method(Product, 'find', filter => {
    tracked = filter
    const query = {}
    for (const method of ['populate', 'sort', 'skip']) query[method] = () => query
    query.limit = async () => []
    return query
  })
  t.mock.method(Product, 'countDocuments', async () => 0)
  t.mock.method(Product, 'distinct', async () => [])
  const app = express()
  app.use('/products', router)
  const server = app.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await new Promise(resolve => server.once('listening', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  const request = query => fetch(origin + '/products?' + new URLSearchParams(query))

  assert.equal((await request({ category: 'Skincare', material: 'diamond' })).status, 400)
  assert.equal((await request({ category: 'Jewellery', material: 'unknown' })).status, 400)
  assert.equal((await request({ category: 'Jewellery', productType: 'Loose gemstone' })).status, 400)
  assert.equal((await request({ category: 'Jewellery', productType: 'Ring', material: 'diamond', market: 'CA' })).status, 200)
  assert.deepEqual(tracked, {
    category: { $in: ['Jewellery'] },
    approvalStatus: 'approved',
    planVisibilityStatus: { $ne: 'paused' },
    marketCode: 'CA',
    productType: 'Ring',
    jewelleryMaterials: { $in: ['natural-diamond', 'lab-grown-diamond'] }
  })
})
