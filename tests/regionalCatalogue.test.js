const test = require('node:test')
const assert = require('node:assert/strict')
const { Types } = require('mongoose')
const Product = require('../models/product')
const { syncRegionalCatalogue } = require('../services/regionalCatalogue')

test('copies approved launch products as indicative Nigerian previews', async t => {
  const source = {
    _id: new Types.ObjectId('6a1aec0cfab7706bebb46e19'), name: 'Serum', brand: 'Test Beauty',
    price: 20, category: 'Skincare', description: 'A test product', image: '/example.webp',
    countInStock: 50, variants: [{ name: '30 ml', price: 23, countInStock: 12 }]
  }
  const tool = {
    ...source, _id: new Types.ObjectId('6a1aec0cfab7706bebb46e35'), name: 'Makeup Brush Set',
    category: 'Tools & Accessories', productType: 'Brush'
  }
  t.mock.method(Product, 'find', filter => {
    assert.equal(filter.marketCode, 'GB')
    assert.equal(filter.approvalStatus, 'approved')
    assert.equal(filter._id.$in.length, 27)
    assert.ok(filter._id.$in.includes(String(source._id)))
    assert.ok(!filter._id.$in.includes('6a1aec0cfab7706bebb46e30'))
    return { lean: async () => [source, tool] }
  })
  const bulk = t.mock.method(Product, 'bulkWrite', async operations => {
    const backfill = operations.find(operation => operation.updateOne.filter.productType)
    if (backfill) source.productType = backfill.updateOne.update.$set.productType
  })
  const pause = t.mock.method(Product, 'updateMany', async () => {})
  await syncRegionalCatalogue()
  await syncRegionalCatalogue()
  assert.equal(bulk.mock.callCount(), 3)
  const [backfill] = bulk.mock.calls[0].arguments
  assert.equal(backfill.length, 1)
  assert.deepEqual(backfill[0].updateOne.filter.productType, { $in: [null, ''] })
  assert.equal(backfill[0].updateOne.update.$set.productType, 'Serum')
  const [operations] = bulk.mock.calls[1].arguments
  assert.deepEqual(operations, bulk.mock.calls[2].arguments[0])
  assert.equal(operations.length, 6)
  const nigeria = operations.filter(({ updateOne }) => updateOne.update.$set.marketCode === 'NG')
  assert.equal(nigeria.length, 2)
  const preview = nigeria.find(({ updateOne }) => updateOne.filter.catalogueReferenceId === tool._id).updateOne
  assert.equal(preview.filter.catalogueReferenceId, tool._id)
  assert.equal(preview.update.$set.price, 35840)
  assert.equal(preview.update.$set.currency, 'NGN')
  assert.equal(preview.update.$set.countInStock, 0)
  assert.equal(preview.update.$set.variants[0].price, 41216)
  assert.equal(preview.update.$set.seller, undefined)
  const record = new Product({ ...preview.update.$set, catalogueReferenceId: tool._id })
  assert.equal(record.validateSync()?.errors.price, undefined)
  assert.deepEqual(operations.filter(({ updateOne }) => updateOne.filter.catalogueReferenceId === source._id).map(({ updateOne }) => {
    assert.notEqual(String(updateOne.filter._id), String(source._id))
    assert.equal(updateOne.filter.catalogueReferenceId, source._id)
    assert.equal(updateOne.upsert, true)
    const preview = updateOne.update.$set
    assert.equal(preview.countInStock, 0)
    assert.equal(preview.productType, 'Serum')
    assert.equal(preview.variants[0].countInStock, 0)
    assert.equal(preview.seller, undefined)
    return [preview.marketCode, preview.currency, preview.price]
  }), [['US', 'USD', 26.21], ['CA', 'CAD', 37.34], ['NG', 'NGN', 35840]])
  assert.deepEqual(pause.mock.calls[0].arguments[0].catalogueReferenceId.$nin, [source._id, tool._id])
  assert.deepEqual(pause.mock.calls[0].arguments[0].marketCode.$in, ['US', 'CA', 'NG'])
})
