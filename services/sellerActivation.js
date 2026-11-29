const Product = require('../models/product')
const User = require('../models/user')

const canSellAfterActivation = (status) => ['paid', 'waived'].includes(status)

const getSellerActivationStatus = async (user, marketplace) => {
  const status = user?.sellerProfile?.activationStatus || 'unpaid'
  if (!marketplace.sellerActivationRequired || status !== 'unpaid' || !user?.isSeller) return status

  // Preserve access for sellers who already submitted products before activation was required.
  if (!(await Product.exists({ seller: user._id }))) return status
  const existing = await User.findOneAndUpdate(
    { _id: user._id, 'sellerProfile.activationStatus': { $in: [null, 'unpaid'] } },
    { $set: { 'sellerProfile.activationStatus': 'waived' } },
    { new: true, projection: { 'sellerProfile.activationStatus': 1 } }
  )
  if (existing) return 'waived'
  const current = await User.findById(user._id).select('sellerProfile.activationStatus')
  return current?.sellerProfile?.activationStatus || status
}

module.exports = { canSellAfterActivation, getSellerActivationStatus }
