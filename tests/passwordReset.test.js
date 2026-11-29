const test = require('node:test')
const assert = require('node:assert/strict')
const { validationResult } = require('express-validator')
const bcrypt = require('bcryptjs')
const User = require('../models/user')
const email = require('../utils/email')
const { hashToken } = require('../utils/authSession')
const { validatePasswordReset } = require('../middleware/security')
const { requestPasswordReset, confirmPasswordReset } = require('../services/passwordReset')

const account = { _id: '605bcca50301b661a8a5d930', email: 'buyer@example.test' }
const resetPassword = 'StrongerPass!42'
const response = () => ({
  statusCode: 200,
  status(code) { this.statusCode = code; return this },
  json(body) { this.body = body; return this },
  clearCookie() {}
})

test('reset email contains a single-use secret while the database stores its hash', async t => {
  let saved
  t.mock.method(email, 'getEmailTransportConfig', () => ({ from: 'Glory <support@example.test>' }))
  t.mock.method(User, 'findOneAndUpdate', async (query, update) => {
    assert.equal(query.password.$type, 'string')
    assert.equal(query.$or[1]['passwordReset.requestedAt'].$lte instanceof Date, true)
    if (query.email !== account.email) return null
    saved = update.$set.passwordReset
    return account
  })
  const send = t.mock.method(email, 'sendPasswordResetEmail', async () => {})
  const known = response()
  const unknown = response()
  await requestPasswordReset({ body: { email: account.email } }, known)
  await requestPasswordReset({ body: { email: 'unknown@example.test' } }, unknown)
  assert.equal(known.statusCode, 202)
  assert.deepEqual(known.body, unknown.body)
  assert.equal(send.mock.callCount(), 1)
  const [{ to, link }] = send.mock.calls[0].arguments
  assert.equal(to, account.email)
  const url = new URL(link)
  assert.equal(url.pathname, '/reset-password')
  assert.equal(url.search, '')
  const [id, secret] = new URLSearchParams(url.hash.slice(1)).get('token').split('.')
  assert.equal(id, account._id)
  assert.match(secret, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(saved.tokenHash, hashToken(secret))
  assert.equal(saved.expiresAt.getTime() - saved.requestedAt.getTime(), 30 * 60 * 1000)
  assert.equal(new User({ passwordReset: saved }).toJSON().passwordReset, undefined)
})

test('confirmation consumes the token atomically and invalidates previous sessions and challenges', async t => {
  const secret = 'A'.repeat(43)
  const token = `${account._id}.${secret}`
  t.mock.method(User, 'exists', async query => {
    assert.equal(query._id, account._id)
    assert.equal(query['passwordReset.tokenHash'], hashToken(secret))
    assert.ok(query['passwordReset.expiresAt'].$gt instanceof Date)
    return true
  })
  let claimed = false
  t.mock.method(User, 'updateOne', async (query, update) => {
    if (claimed) return { modifiedCount: 0 }
    claimed = true
    assert.equal(query['passwordReset.tokenHash'], hashToken(secret))
    assert.deepEqual(update.$set.authSessions, [])
    assert.deepEqual(update.$set['twoFactor.login'], {})
    assert.equal(update.$set['twoFactor.enabled'], undefined)
    assert.equal(update.$unset.passwordReset, 1)
    assert.ok(await bcrypt.compare(resetPassword, update.$set.password))
    return { modifiedCount: 1 }
  })
  const req = { body: { token, password: resetPassword } }
  const first = response()
  const second = response()
  await Promise.all([confirmPasswordReset(req, first), confirmPasswordReset(req, second)])
  assert.deepEqual([first.statusCode, second.statusCode].sort(), [200, 400])
})

test('invalid or expired tokens do not hash a password or create a session', async t => {
  t.mock.method(User, 'exists', async () => false)
  const hash = t.mock.method(User, 'hashPassword', () => assert.fail('must not hash'))
  const res = response()
  await confirmPasswordReset({ body: { token: `${account._id}.${'A'.repeat(43)}`, password: resetPassword } }, res)
  assert.equal(res.statusCode, 400)
  assert.equal(hash.mock.callCount(), 0)
})

test('reset validation rejects malformed links and passwords above the bcrypt byte limit', async () => {
  const validate = async body => {
    const req = { body }
    for (const rule of validatePasswordReset) await rule.run(req)
    return validationResult(req).array().map(error => error.path)
  }
  const token = `${account._id}.${'A'.repeat(43)}`
  assert.deepEqual(await validate({ token, password: resetPassword }), [])
  assert.deepEqual(await validate({ token: 'invalid', password: resetPassword }), ['token'])
  assert.deepEqual(await validate({ token, password: resetPassword + 'é'.repeat(40) }), ['password'])
})
