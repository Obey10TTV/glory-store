const test = require('node:test')
const assert = require('node:assert/strict')
const PageView = require('../models/pageView')
const router = require('../routes/analyticsRoutes')

const handler = router.stack.find(layer => layer.route?.path === '/page-view').route.stack.at(-1).handle
const response = () => ({
  status(code) { this.code = code; return this },
  json(body) { this.body = body; return this },
  sendStatus(code) { this.code = code; return this }
})

test('analytics increments a daily section count without saving request or account data', async t => {
  const update = t.mock.method(PageView, 'updateOne', async () => ({}))
  const res = response()
  await handler({ body: { page: 'product', query: 'private' }, ip: '127.0.0.1', user: { _id: 'private' } }, res)
  assert.equal(res.code, 204)
  const [filter, changes] = update.mock.calls[0].arguments
  assert.match(filter._id, /^\d{4}-\d{2}-\d{2}:product$/)
  assert.deepEqual(changes.$inc, { count: 1 })
  assert.deepEqual(Object.keys(changes.$setOnInsert).sort(), ['day', 'page'])
})

test('analytics rejects full URLs and private page names', async t => {
  const update = t.mock.method(PageView, 'updateOne', async () => ({}))
  for (const page of ['/products/example?email=private', 'account', { $ne: '' }]) {
    const res = response()
    await handler({ body: { page } }, res)
    assert.equal(res.code, 400)
  }
  assert.equal(update.mock.callCount(), 0)
})
