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
  assert.equal(second.$or[0].name.test('Pear Balm'), true)
  assert.deepEqual(second._id, { $nin: ['first'] })
})
