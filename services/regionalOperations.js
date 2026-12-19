const { MARKET_CODES, normalizeMarketCode } = require('./marketplaceService')

const setupMarkets = {
  NG: {
    name: 'Nigeria',
    currency: 'NGN',
    requirements: [
      ['entity', 'Local entity and signing authority'],
      ['tax', 'Tax and accounting arrangements'],
      ['payments', 'Banking and seller billing readiness'],
      ['catalogue', 'Product compliance and seller onboarding'],
      ['support', 'Customer support and complaints'],
      ['privacy', 'Privacy and security readiness']
    ]
  }
}

const regionalRoles = ['verification_reviewer', 'regional_manager', 'regional_approver']
const administrativeMarketCodes = [...MARKET_CODES, ...Object.keys(setupMarkets)]
const marketsForRole = role => {
  if (role === 'verification_reviewer') return MARKET_CODES
  return role === 'regional_manager' ? administrativeMarketCodes : Object.keys(setupMarkets)
}

const getOpenMarketCodes = async () => {
  if (process.env.GLORY_NIGERIA_ENABLED !== 'true') return MARKET_CODES
  try {
    const Requirement = require('../models/regionalRequirement')
    const keys = setupMarkets.NG.requirements.map(([key]) => key)
    const verified = await Requirement.distinct('key', {
      marketCode: 'NG', key: { $in: keys }, status: 'verified',
      reviewedBy: { $exists: true, $ne: null },
      $expr: { $ne: ['$submittedBy', '$reviewedBy'] }
    })
    if (keys.every(key => verified.includes(key))) return [...MARKET_CODES, 'NG']
  } catch {
    // A failed readiness lookup never opens a new market.
  }
  return MARKET_CODES
}

const requireOpenMarket = async (req, res, next) => {
  const references = [req.query?.market, req.query?.marketCode, req.body?.market, req.body?.marketCode].flat()
  if (references.some(value => typeof value === 'string' && normalizeMarketCode(value) === 'NG')
    && !(await getOpenMarketCodes()).includes('NG')) {
    return res.status(409).json({ message: 'The Nigeria marketplace is in preparation.' })
  }
  next()
}

module.exports = { administrativeMarketCodes, getOpenMarketCodes, marketsForRole, regionalRoles, requireOpenMarket, setupMarkets }
