const { createCipheriv, randomBytes } = require('node:crypto')

const taxEncryptionKey = () => {
  const value = process.env.SELLER_TAX_DATA_KEY
  return process.env.UK_SELLER_TAX_COLLECTION_ENABLED === 'true' && /^[a-f0-9]{64}$/i.test(value || '')
    ? Buffer.from(value, 'hex') : null
}

const normalizeNationalInsuranceNumber = input => {
  if (typeof input !== 'string' || input.length > 32) return null
  const value = input.replace(/\s/g, '').toUpperCase()
  return /^[A-CEGHJ-PR-TW-Z][A-CEGHJ-NPR-TW-Z]\d{6}[A-D]$/.test(value)
    && !['BG', 'GB', 'KN', 'NK', 'NT', 'TN', 'ZZ'].includes(value.slice(0, 2)) ? value : null
}

const encryptNationalInsuranceNumber = (number, sellerId, key) => {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(`uk-seller-nino:v1:${sellerId}`))
  const ciphertext = Buffer.concat([cipher.update(number, 'utf8'), cipher.final()])
  return ['v1', nonce.toString('base64url'), cipher.getAuthTag().toString('base64url'), ciphertext.toString('base64url')].join('.')
}

module.exports = { taxEncryptionKey, normalizeNationalInsuranceNumber, encryptNationalInsuranceNumber }
