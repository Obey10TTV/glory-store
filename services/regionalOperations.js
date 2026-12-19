const { MARKET_CODES } = require('./marketplaceService')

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

const requireOpenMarket = (req, res, next) => {
  const references = [req.query?.market, req.query?.marketCode, req.body?.market, req.body?.marketCode].flat()
  if (references.some(value => typeof value === 'string' && /^(ng|nga|nigeria)$/i.test(value.trim()))) {
    return res.status(409).json({ message: 'The Nigeria marketplace is in preparation.' })
  }
  next()
}

module.exports = { administrativeMarketCodes, marketsForRole, regionalRoles, requireOpenMarket, setupMarkets }
