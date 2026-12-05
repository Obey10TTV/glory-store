const test = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const express = require('express')
const cookieParser = require('cookie-parser')
const User = require('../models/user')
const Grant = require('../models/adminMarketGrant')
const AuditLog = require('../models/auditLog')
const { createAccessToken, ACCESS_COOKIE } = require('../utils/authSession')
const { protect, admin } = require('../middleware/auth')

test('a dedicated Canada reviewer can read only Canadian queue metadata with an active grant', async t => {
  process.env.JWT_SECRET = 'synthetic-regional-reviewer-test-secret'
  const reviewer = new User({
    isEmailVerified: true, verificationReviewerAccount: true, twoFactor: { enabled: true },
    authSessions: [{ sessionId: 'synthetic-session', mfaVerified: true, expiresAt: new Date(Date.now() + 60_000) }]
  })
  const buyer = new User({ isEmailVerified: true, twoFactor: { enabled: true }, authSessions: reviewer.authSessions })
  const caSeller = new User({
    email: 'ca-seller@example.test', isSeller: true,
    sellerProfile: { brandName: 'Canadian Sample', marketCode: 'CA', verificationStatus: 'pending' }
  })
  const ukSeller = new User({
    email: 'uk-seller@example.test', isSeller: true,
    sellerProfile: { brandName: 'UK Sample', marketCode: 'GB', verificationStatus: 'pending' }
  })
  const chain = value => {
    const query = { lean: async () => value }
    for (const method of ['select', 'sort', 'skip', 'limit']) query[method] = () => query
    return query
  }
  t.mock.method(User, 'findById', id => ({
    select: async () => [reviewer, buyer].find(account => String(account._id) === String(id))
  }))
  let grantAvailable = true
  t.mock.method(Grant, 'find', filter => {
    assert.equal(String(filter.account), String(reviewer._id))
    assert.equal(filter.role, 'verification_reviewer')
    assert.equal(filter.revokedAt, null)
    assert.ok(filter.expiresAt.$gt instanceof Date)
    assert.ok(filter.approvedBy.$nin.includes(reviewer._id))
    return chain(grantAvailable ? [{ marketCode: 'CA' }] : [])
  })
  const list = t.mock.method(User, 'find', filter => {
    assert.equal(filter.isSeller, true)
    assert.equal(filter['sellerProfile.marketCode'], 'CA')
    assert.equal(filter['sellerProfile.verificationStatus'], 'pending')
    return chain([caSeller])
  })
  const lookup = t.mock.method(User, 'findOne', filter => {
    assert.equal(filter.isSeller, true)
    assert.equal(filter['sellerProfile.marketCode'], 'CA')
    return chain(String(filter._id) === String(caSeller._id) ? caSeller : null)
  })
  let auditAvailable = true
  const writeAudit = t.mock.method(AuditLog, 'create', async record => {
    assert.equal(record.marketCode, 'CA')
    assert.equal(String(record.actor), String(reviewer._id))
    if (!auditAvailable) throw new Error('Simulated audit write failure')
  })

  const app = express()
  app.use(cookieParser())
  app.use('/api/admin/verification', require('../routes/verificationAdminRoutes'))
  app.use('/api/admin', require('../routes/adminRoutes'))
  const shared = express.Router()
  shared.get('/admin', protect, admin, (_req, res) => res.json({ items: [] }))
  shared.get('/mine', protect, (_req, res) => res.json({ items: [] }))
  app.use('/api/reports', shared)
  const server = app.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')
  const path = '/api/admin/verification'
  const request = (url, account = reviewer) => fetch(`http://127.0.0.1:${server.address().port}${url}`, {
    headers: account ? { Cookie: `${ACCESS_COOKIE}=${createAccessToken(String(account._id), 'synthetic-session')}` } : {}
  })

  assert.equal((await request(path + '/access', null)).status, 401)
  assert.equal((await request(path + '/access', buyer)).status, 403)
  reviewer.authSessions[0].mfaVerified = false
  assert.equal((await request(path + '/access')).status, 403)
  reviewer.authSessions[0].mfaVerified = true
  assert.deepEqual(await (await request(path + '/access')).json(), { markets: ['CA'] })

  assert.equal((await request(path + '/GB/sellers')).status, 403)
  assert.equal((await request(`${path}/GB/sellers/${ukSeller._id}`)).status, 403)
  assert.equal(list.mock.callCount(), 0)
  assert.equal(lookup.mock.callCount(), 0)
  assert.equal((await request(`${path}/CA/sellers/${ukSeller._id}`)).status, 404)
  assert.equal((await request('/api/admin/users')).status, 403)
  assert.equal((await request(`/api/admin/users/${caSeller._id}/documents/000000000000000000000001/file`)).status, 403)
  assert.equal((await request('/api/reports/admin')).status, 403)
  assert.equal((await request('/api/reports/mine')).status, 403)
  assert.equal((await request(path + '/CA/sellers?status=incomplete')).status, 400)

  const queue = await request(path + '/CA/sellers?market=GB')
  assert.equal(queue.status, 200)
  assert.equal(queue.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(await queue.json(), {
    items: [{ id: String(caSeller._id), brand: 'Canadian Sample', market: 'CA', status: 'pending' }],
    hasNextPage: false
  })
  const record = await request(`${path}/CA/sellers/${caSeller._id}`)
  assert.equal(record.status, 200)
  assert.equal((await record.json()).email, undefined)
  assert.deepEqual(writeAudit.mock.calls.map(call => call.arguments[0].action), ['verification_queue_read', 'verification_record_read'])

  auditAvailable = false
  assert.equal((await request(path + '/CA/sellers')).status, 503)
  grantAvailable = false
  assert.equal((await request(path + '/CA/sellers')).status, 403)
  grantAvailable = true
  reviewer.authSessions[0].expiresAt = new Date(0)
  assert.equal((await request(path + '/CA/sellers')).status, 401)
})

test('verification grants reject self-approval', () => {
  const account = new User()._id
  const grant = new Grant({ account, approvedBy: account, role: 'verification_reviewer', marketCode: 'CA', expiresAt: new Date() })
  assert.match(grant.validateSync().errors.approvedBy.message, /different approver/)
})
