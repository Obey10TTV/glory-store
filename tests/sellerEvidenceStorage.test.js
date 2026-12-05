const test = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const express = require('express')
const sharp = require('sharp')
const User = require('../models/user')
const { SellerEvidenceFile } = require('../models/sellerEvidenceFile')
const auth = require('../middleware/auth')

test('seller evidence is validated, stored privately, and downloadable only by a 2FA admin', async t => {
  const seller = new User({
    isSeller: true,
    isEmailVerified: true,
    twoFactor: { enabled: true },
    sellerProfile: { identityVerification: { status: 'verified' } },
  })
  t.mock.method(auth, 'protect', (req, res, next) => {
    const role = req.get('test-role')
    req.user = role === 'seller' ? seller : { isAdmin: true, twoFactor: { enabled: true } }
    req.authSession = { mfaVerified: role !== 'admin-without-mfa' }
    next()
  })
  t.mock.method(User, 'findById', async id => String(id) === String(seller._id) ? seller : null)
  const session = {}
  t.mock.method(User.db, 'transaction', async handler => handler(session))
  t.mock.method(seller, 'save', async options => assert.equal(options.session, session))

  const files = new Map()
  t.mock.method(SellerEvidenceFile.prototype, 'save', async function (options) {
    assert.equal(options.session, session)
    files.set(String(this._id), this)
  })
  t.mock.method(SellerEvidenceFile, 'deleteOne', async (filter, options) => {
    assert.equal(options.session, session)
    assert.equal(String(filter.seller), String(seller._id))
    files.delete(String(filter._id))
  })
  t.mock.method(SellerEvidenceFile, 'findOne', filter => ({
    async select(field) {
      assert.equal(field, '+content')
      const file = files.get(String(filter._id))
      return String(file?.seller) === String(filter.seller) ? file : null
    },
  }))
  const cloudinary = require('cloudinary').v2
  const uploadToCloudinary = t.mock.method(cloudinary.uploader, 'upload_stream', () => {
    throw new Error('Cloudinary private uploads unavailable')
  })

  const app = express()
  app.use('/api/upload', require('../routes/uploadRoutes'))
  app.use('/api/admin', require('../routes/adminRoutes'))
  const server = app.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`

  const upload = content => {
    const body = new FormData()
    body.set('type', 'address')
    body.set('kind', 'bank_statement')
    body.set('document', new Blob([content], { type: 'image/png' }), 'sample.png')
    return fetch(`${base}/api/upload/seller-document`, { method: 'POST', body, headers: { 'test-role': 'seller' } })
  }
  const invalid = await upload('This is not a PNG.')
  assert.equal(invalid.status, 400)
  assert.equal(files.size, 0)
  const sample = await sharp({
    create: { width: 64, height: 64, channels: 3, background: '#efe8e6' },
  }).png().toBuffer()
  const uploaded = await upload(sample)
  assert.equal(uploaded.status, 201)
  const { document } = await uploaded.json()
  assert.equal(document.status, 'pending')
  assert.equal(document.publicId, undefined)
  assert.equal(document.content, undefined)
  const firstFileId = [...files.keys()][0]
  assert.equal((await upload(sample)).status, 201)
  assert.equal(files.has(firstFileId), false)
  assert.equal(files.size, 1)
  assert.equal(uploadToCloudinary.mock.callCount(), 0)

  const lookup = await fetch(`${base}/api/admin/users/${seller._id}/documents/${document._id}`, {
    headers: { 'test-role': 'admin' },
  })
  assert.equal(lookup.status, 200)
  const { url } = await lookup.json()
  for (const role of ['seller', 'admin-without-mfa']) {
    const denied = await fetch(base + url, { headers: { 'test-role': role } })
    assert.equal(denied.status, 403)
  }
  const download = await fetch(base + url, { headers: { 'test-role': 'admin' } })
  assert.equal(download.status, 200)
  assert.equal(download.headers.get('cache-control'), 'private, no-store')
  assert.match(download.headers.get('content-disposition'), /^attachment/)
  assert.equal(download.headers.get('content-type'), 'image/webp')
  const body = Buffer.from(await download.arrayBuffer())
  assert.equal(body.toString('ascii', 8, 12), 'WEBP')
})
