const test = require('node:test')
const assert = require('node:assert/strict')
const Product = require('../models/product')
const router = require('../routes/productRoutes')

test('one-letter suggestions prefer name prefixes and remain in the requested marketplace', async (t) => {
  const prefix = { _id: 'first', name: 'Aloe Cleanser' }
  const related = { _id: 'second', name: 'Pear Balm' }
  const load = t.mock.method(Product, 'find', function () {
    return {
      select() { return this },
      sort() { return this },
      limit() { return this },
      maxTimeMS() { return this },
      lean: async () => load.mock.callCount() === 1 ? [prefix] : [related]
    }
  })
  const route = router.stack.find(layer => layer.route?.path === '/suggestions')
  const res = { json(body) { this.body = body } }
  await route.route.stack[0].handle({ query: { q: 'a', market: 'GB' } }, res)
  assert.deepEqual(res.body.items, [prefix, related])
  const [first, second] = load.mock.calls.map(call => call.arguments[0])
  assert.equal(first.marketCode, 'GB')
  assert.equal(second.marketCode, 'GB')
  assert.equal(first.name.test('Aloe Cleanser'), true)
  assert.equal(first.name.test('Pear Balm'), false)
  assert.equal(second.$and[0].$or[0].name.test('Pear Balm'), true)
  assert.deepEqual(second._id, { $nin: ['first'] })
})

test('global suggestions allow only active markets and match all search words', async (t) => {
  const load = t.mock.method(Product, 'find', () => ({
    select() { return this },
    sort() { return this },
    limit() { return this },
    maxTimeMS() { return this },
    lean: async () => []
  }))
  const route = router.stack.find(layer => layer.route?.path === '/suggestions')
  await route.route.stack[0].handle({ query: { q: 'Mielle  rosemary', market: 'all' } }, { json() {} })
  const [prefix, related] = load.mock.calls.map(call => call.arguments[0])
  assert.deepEqual(prefix.marketCode, { $in: ['GB', 'US', 'CA'] })
  assert.deepEqual(related.marketCode, prefix.marketCode)
  assert.equal(related.$and[0].$or[1].brand.test('Mielle'), true)
  assert.equal(related.$and[1].$or[0].name.test('Rosemary Mint Hair Growth Oil'), true)
})

test('suggestions match familiar spellings of catalogue categories', async (t) => {
  const load = t.mock.method(Product, 'find', () => ({
    select() { return this },
    sort() { return this },
    limit() { return this },
    maxTimeMS() { return this },
    lean: async () => []
  }))
  const route = router.stack.find(layer => layer.route?.path === '/suggestions')
  const suggest = route.route.stack[0].handle
  await suggest({ query: { q: 'perfume', market: 'CA' } }, { json() {} })
  await suggest({ query: { q: 'skin care', market: 'CA' } }, { json() {} })
  const perfume = load.mock.calls[1].arguments[0].$and[0].$or
  const skincare = load.mock.calls[3].arguments[0].$and[0].$or
  assert.deepEqual(perfume.at(-1), { category: 'Fragrance' })
  assert.equal(skincare[2].category.test('Skincare'), true)
  assert.equal(skincare[0].name.test('Skin Care Set'), true)
})
