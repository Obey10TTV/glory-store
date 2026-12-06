const test = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const express = require('express')
const cookieParser = require('cookie-parser')
const User = require('../models/user')
const Grant = require('../models/adminMarketGrant')
const AuditLog = require('../models/auditLog')
const { createAccessToken, ACCESS_COOKIE } = require('../utils/authSession')

test('MFA Super Admins can grant and revoke reviewed roles for another eligible account', async t => {
  process.env.JWT_SECRET = 'synthetic-access-manager-test-secret'
  const authSessions = [{ sessionId: 'manager-session', mfaVerified: true, expiresAt: new Date(Date.now() + 60_000) }]
  const administrator = new User({ email: 'owner@example.test', isAdmin: true, isSuperAdmin: true, twoFactor: { enabled: true }, authSessions })
  const ordinaryAdmin = new User({ isAdmin: true, twoFactor: { enabled: true }, authSessions })
  const recipient = new User({ email: 'reviewer@example.test', isEmailVerified: true, twoFactor: { enabled: true } })
  const seller = new User({ email: 'seller@example.test', isEmailVerified: true, isSeller: true, twoFactor: { enabled: true } })
  const noMfa = new User({ email: 'no-mfa@example.test', isEmailVerified: true })
  const accounts = [administrator, ordinaryAdmin, recipient, seller, noMfa]
  const session = { fixtureSession: true }
  const writes = []
  const audits = []

  t.mock.method(User, 'findById', id => ({ select: async () => accounts.find(a => String(a._id) === String(id)) }))
  t.mock.method(User, 'findOne', ({ email }) => ({ select: () => ({ session: async currentSession => {
    assert.equal(currentSession, session)
    return accounts.find(account => account.email === email)
  } }) }))
  t.mock.method(User.db, 'transaction', execute => execute(session))
  t.mock.method(User, 'updateOne', async (query, change, options) => {
    assert.equal(options.session, session)
    writes.push({ target: String(query._id), change })
    const account = accounts.find(a => String(a._id) === String(query._id))
    Object.assign(account, change.$set)
    return { modifiedCount: 1 }
  })
  const grants = t.mock.method(Grant, 'updateOne', async (query, change, options) => {
    assert.equal(options.session, session)
    assert.equal(String(query.account), String(recipient._id))
    assert.equal(query.marketCode, 'CA')
    assert.equal(query.role, 'verification_reviewer')
    if (options.upsert) {
      assert.equal(String(change.$set.approvedBy), String(administrator._id))
      assert.ok(change.$set.expiresAt > new Date())
      assert.equal(change.$set.revokedAt, null)
    } else {
      assert.equal(query.revokedAt, null)
      assert.ok(change.$set.revokedAt instanceof Date)
    }
    return { modifiedCount: 1 }
  })
  t.mock.method(AuditLog, 'create', async ([record], options) => {
    assert.equal(options.session, session)
    assert.equal(String(record.actor), String(administrator._id))
    audits.push(record)
  })
  const app = express()
  app.use(express.json(), cookieParser())
  app.use('/api/admin/access', require('../routes/adminAccessRoutes'))
  const server = app.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')

  const request = (scope, body, method = 'PUT', account = administrator) =>
    fetch('http://127.0.0.1:' + server.address().port + '/api/admin/access/' + scope, {
      method, headers: { 'Content-Type': 'application/json', Cookie: ACCESS_COOKIE + '=' + createAccessToken(String(account._id), 'manager-session') },
      body: JSON.stringify(body)
    })

  const regional = { email: recipient.email, market: 'CA', days: 30 }
  assert.equal((await request('regional', regional, 'PUT', ordinaryAdmin)).status, 403)
  administrator.authSessions[0].mfaVerified = false
  assert.equal((await request('regional', regional)).status, 403)
  administrator.authSessions[0].mfaVerified = true
  assert.equal((await request('regional', { ...regional, email: administrator.email })).status, 403)
  assert.equal((await request('regional', { ...regional, email: noMfa.email })).status, 409)
  assert.equal((await request('regional', { ...regional, email: seller.email })).status, 409)
  assert.equal((await request('regional', { ...regional, market: 'all' })).status, 400)
  assert.equal((await request('regional', { ...regional, days: 91 })).status, 400)
  assert.equal(writes.length, 0)
  assert.equal(grants.mock.callCount(), 0)

  assert.equal((await request('regional', regional)).status, 200)
  assert.deepEqual(writes[0].change.$set, { verificationReviewerAccount: true, authSessions: [] })
  assert.equal((await request('global', { email: recipient.email })).status, 409)
  assert.equal((await request('regional', regional, 'DELETE')).status, 200)
  assert.equal((await request('global', { email: seller.email })).status, 200)
  assert.equal((await request('global', { email: seller.email }, 'DELETE')).status, 200)
  assert.deepEqual(audits.map(audit => audit.action), ['regional_reviewer_granted', 'regional_reviewer_revoked', 'administrator_granted', 'administrator_revoked'])
})
