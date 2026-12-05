const test = require('node:test')
const assert = require('node:assert/strict')
const { createDecipheriv } = require('node:crypto')
const { normalizeNationalInsuranceNumber, encryptNationalInsuranceNumber, taxEncryptionKey } = require('../utils/ukSellerTax')
const { signMedia, verifiedMediaUrl, canCustomizeStorefront } = require('../utils/sellerMedia')
const User = require('../models/user')
const Promotion = require('../models/promotion')

test('seller media receipts bind the uploaded asset to the seller, placement and media type', () => {
  process.env.JWT_SECRET = 'test-only-secret'
  const media = { url: 'https://res.cloudinary.com/glory/image/upload/test.webp', mediaType: 'image' }
  media.receipt = signMedia('seller-a', 'homepage_featured', media.url, media.mediaType)
  assert.equal(verifiedMediaUrl('seller-a', 'homepage_featured', media), media.url)
  assert.equal(verifiedMediaUrl('seller-b', 'homepage_featured', media), null)
  assert.equal(verifiedMediaUrl('seller-a', 'storefront', media), null)
  assert.equal(verifiedMediaUrl('seller-a', 'homepage_featured', { ...media, mediaType: 'video' }), null)
})

test('storefront media access needs a paid plan or a paid campaign that has not ended', async t => {
  const seller = new User({ sellerProfile: { marketCode: 'GB' } })
  const campaign = t.mock.method(Promotion, 'exists', async (filter) => {
    assert.equal(filter.marketCode, 'GB')
    assert.ok(filter.endsAt.$gt instanceof Date)
    assert.deepEqual(filter.activatedAt, { $type: 'date' })
    return null
  })
  assert.equal(await canCustomizeStorefront(seller, 'GB'), false)
  campaign.mock.mockImplementation(async () => ({ _id: 'booked' }))
  assert.equal(await canCustomizeStorefront(seller, 'GB'), true)
  seller.sellerProfile.membershipPlanCode = 'studio'
  seller.sellerProfile.membershipStatus = 'active'
  assert.equal(await canCustomizeStorefront(seller, 'GB'), true)
  assert.equal(campaign.mock.callCount(), 2)
})

test('UK tax collection is opt-in and stored ciphertext never appears in user JSON', () => {
  delete process.env.UK_SELLER_TAX_COLLECTION_ENABLED
  process.env.SELLER_TAX_DATA_KEY = 'ab'.repeat(32)
  assert.equal(taxEncryptionKey(), null)
  process.env.UK_SELLER_TAX_COLLECTION_ENABLED = 'true'
  const key = taxEncryptionKey()
  const number = normalizeNationalInsuranceNumber(' ab 12 34 56 c ')
  assert.equal(number, 'AB123456C')
  assert.equal(normalizeNationalInsuranceNumber('QQ123456B'), null)
  assert.equal(normalizeNationalInsuranceNumber('AB123456X'), null)
  const seller = new User()
  const encrypted = encryptNationalInsuranceNumber(number, seller._id, key)
  assert.notEqual(encrypted, encryptNationalInsuranceNumber(number, seller._id, key))
  const [version, nonce, tag, ciphertext] = encrypted.split('.')
  assert.equal(version, 'v1')
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64url'))
  decipher.setAAD(Buffer.from(`uk-seller-nino:v1:${seller._id}`))
  decipher.setAuthTag(Buffer.from(tag, 'base64url'))
  assert.equal(Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString(), number)
  seller.sellerProfile.ukTaxNumberCiphertext = encrypted
  assert.equal(seller.toJSON().sellerProfile.ukTaxNumberCiphertext, undefined)
  assert.equal(seller.toObject().sellerProfile.ukTaxNumberCiphertext, undefined)
})
