const Order = require('../models/order')
const User = require('../models/user')
const { getMarketplaceConfig } = require('./marketplaceService')

async function getRegionalSales(codes) {
  const marketplaceMoney = await Order.aggregate([
    { $match: { isPaid: true, marketCode: { $in: codes } } },
    {
      $group: {
        _id: { market: { $ifNull: ['$marketCode', 'GB'] }, currency: { $ifNull: ['$currency', 'GBP'] } },
        grossMerchandiseValuePence: {
          $sum: {
            $ifNull: [
              '$totalPricePence',
              { $round: [{ $multiply: ['$totalPrice', 100] }, 0] }
            ]
          }
        },
        platformCommissionPence: { $sum: { $ifNull: ['$platformFeeTotalPence', 0] } },
        processorFeePence: { $sum: { $ifNull: ['$processorFeePence', 0] } },
        platformNetPence: { $sum: { $ifNull: ['$platformNetPence', 0] } }
      }
    }
  ])
  const activationMoney = await User.aggregate([
    { $match: { isSeller: true, 'sellerProfile.activationStatus': 'paid', 'sellerProfile.marketCode': { $in: codes } } },
    {
      $group: {
        _id: { market: { $ifNull: ['$sellerProfile.marketCode', 'GB'] }, currency: { $ifNull: ['$sellerProfile.activationCurrency', 'GBP'] } },
        sellerActivationRevenuePence: { $sum: '$sellerProfile.activationAmountPence' }
      }
    }
  ])
  const salesByMarket = Object.fromEntries(codes.map(code => {
    const { currency } = getMarketplaceConfig(code)
    const matches = entry => entry._id.market === code && entry._id.currency === currency
    const orders = marketplaceMoney.find(matches) || {}
    const activation = activationMoney.find(matches)?.sellerActivationRevenuePence || 0
    const commission = orders.platformCommissionPence || 0
    return [code, {
      currency,
      totalRevenue: (orders.grossMerchandiseValuePence || 0) / 100,
      platformFeesCollectedPence: commission + activation
    }]
  }))
  return { marketplaceMoney, salesByMarket }
}

module.exports = { getRegionalSales }
