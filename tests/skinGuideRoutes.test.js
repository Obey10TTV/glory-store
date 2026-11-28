const test = require('node:test')
const assert = require('node:assert/strict')
const router = require('../routes/skinGuideRoutes')

const route = (path) => router.stack.find(layer => layer.route?.path === path).route.stack
const response = () => ({
  statusCode: 200,
  status(code) { this.statusCode = code; return this },
  json(body) { this.body = body; return this }
})

test('Skin Guide requires an explicitly verified member', () => {
  const requireVerifiedMember = route('/status')[1].handle
  const denied = response()
  requireVerifiedMember({ user: {} }, denied, () => assert.fail('Email verification is required'))
  assert.equal(denied.statusCode, 403)
  let passed = false
  requireVerifiedMember({ user: { isEmailVerified: true } }, response(), () => { passed = true })
  assert.equal(passed, true)
})

test('Skin Guide question intake stays disabled and hand-off rejects supplied data', async () => {
  const message = response()
  route('/messages').at(-1).handle({ body: { message: 'Sample question' } }, message)
  assert.equal(message.statusCode, 503)
  assert.deepEqual(Object.keys(message.body), ['message'])

  const handoff = response()
  await route('/clinician-handoff').at(-1).handle({ body: { note: 'Sample detail' } }, handoff)
  assert.equal(handoff.statusCode, 400)
  assert.deepEqual(Object.keys(handoff.body), ['message'])
})
