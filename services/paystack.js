const { createHmac, timingSafeEqual, randomUUID } = require('node:crypto')

const enabled = () => {
  const key = process.env.PAYSTACK_SECRET_KEY || ''
  if (process.env.PAYSTACK_MODE === 'test') return process.env.NODE_ENV !== 'production' && key.startsWith('sk_test_')
  return process.env.PAYSTACK_MODE === 'live' && key.startsWith('sk_live_')
}

const request = async (path, payload) => {
  if (!enabled()) throw new Error('Paystack unavailable')
  const response = await fetch('https://api.paystack.co/' + path, {
    method: payload ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + process.env.PAYSTACK_SECRET_KEY, 'Content-Type': 'application/json' },
    body: payload && JSON.stringify(payload),
    signal: AbortSignal.timeout(12000)
  })
  const result = await response.json()
  if (!response.ok || !result.status || !result.data) throw new Error('Paystack request failed')
  return result.data
}

const reference = kind => 'glory-ng-' + kind + '-' + randomUUID()
const validReference = value => /^glory-ng-(ad|order|storefront)-[0-9a-f-]{36}$/.test(value)
const verify = ref => request('transaction/verify/' + encodeURIComponent(ref))

const initialize = async ({ ref, amount, email, split }) => {
  const origin = new URL(process.env.CLIENT_ORIGIN || 'https://glory-ca.vercel.app')
  if (origin.protocol !== 'https:' && !(process.env.PAYSTACK_MODE === 'test' && origin.hostname === 'localhost')) {
    throw new Error('Invalid return URL')
  }
  const route = ref.startsWith('glory-ng-storefront-') ? '/seller/storefront-builder?storefrontPayment=' : split ? '/account?paystackOrder=' : '/seller?promotion=success&session_id='
  const data = await request('transaction/initialize', {
    reference: ref, amount, email, currency: 'NGN', channels: ['card'],
    callback_url: origin.origin + route + ref,
    ...split
  })
  const url = new URL(data.authorization_url)
  if (data.reference !== ref || url.origin !== 'https://checkout.paystack.com') throw new Error('Invalid checkout')
  return url.href
}

const signed = (raw, signature, header, now = Math.floor(Date.now() / 1000)) => {
  if (!enabled() || !Buffer.isBuffer(raw)) return false
  const secret = process.env.PAYSTACK_WEBHOOK_SECRET
  if (header !== undefined || secret) {
    if (!secret?.startsWith('whsec_') || typeof header !== 'string') return false
    const parts = header.split(',').map(part => part.trim())
    const times = parts.filter(part => part.startsWith('t='))
    if (times.length !== 1 || !/^t=\d+$/.test(times[0])) return false
    const timestamp = times[0].slice(2)
    if (Math.abs(now - Number(timestamp)) > 300) return false
    const expected = createHmac('sha512', secret).update(timestamp + '.').update(raw).digest()
    return parts.some(part => {
      const match = /^v1=whk_[a-zA-Z0-9_-]+:([a-f0-9]{128})$/.exec(part)
      return match && timingSafeEqual(expected, Buffer.from(match[1], 'hex'))
    })
  }
  if (!/^[a-f0-9]{128}$/i.test(signature || '')) return false
  const expected = createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(raw).digest()
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'))
}

const confirmed = (data, ref, amount) => data.status === 'success' && data.reference === ref
  && data.currency === 'NGN' && data.amount === amount && data.domain === process.env.PAYSTACK_MODE
  && Number.isSafeInteger(data.id) && data.id > 0

const verifyRefund = async (order, ref, amount) => {
  if (!/^\d{1,20}$/.test(ref)) return false
  const refund = await request('refund/' + ref)
  return refund.status === 'processed' && refund.currency === 'NGN' && refund.amount === amount
    && String(refund.transaction?.id) === order.paymentResult.id
    && !order.refunds.some(entry => entry.providerReference === ref)
}

module.exports = { verifyRefund, enabled, reference, validReference, initialize, verify, signed, confirmed }
