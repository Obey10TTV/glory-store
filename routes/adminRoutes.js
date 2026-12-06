const express = require('express')
const PageView = require('../models/pageView')
const mongoose = require('mongoose')
const router = express.Router()
const User = require('../models/user')
const { SellerEvidenceFile, databaseEvidenceId } = require('../models/sellerEvidenceFile')
const Product = require('../models/product')
const Order = require('../models/order')
const AuditLog = require('../models/auditLog')
const Promotion = require('../models/promotion')
const cloudinary = require('cloudinary').v2
const { protect, admin, superAdmin } = require('../middleware/auth')
const { aggregateOrderStatus, recordConfirmedRefund, releaseOrderInventory } = require('../services/orderService')
const { getSellerActivationStatus, canSellAfterActivation } = require('../services/sellerActivation')
const { getMarketplaceConfig } = require('../services/marketplaceService')
const { enforceSellerPlanVisibility } = require('../services/sellerPlanEnforcementService')
const { sendOrderStatusEmail } = require('../utils/email')
const { recordAudit } = require('../utils/audit')
const { hasOpenFraudCase } = require('../services/fraudCaseService')
const { isCosmeticsCategory } = require('../utils/catalogTaxonomy')
const { getRequiredSellerDocumentTypes, getSellerReviewEvidence, hasVerifiedSellerIdentity, canCompleteSellerReview, completeSellerReview } = require('../utils/sellerVerification')
const { buildEagerTransformations, buildImageProcessingRecord } = require('../utils/productImageProcessing')
const { paidCampaignWindow } = require('../utils/sellerMedia')

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
})

const hasListingEvidence = (product) => {
  const evidence = product.listingEvidence || {}
  const hasCoreEvidence = evidence.status === 'submitted'
    && Boolean(evidence.packagingPhotosConfirmed)
    && Boolean(evidence.declarationAccepted)
    && Boolean(evidence.supplierInvoiceAvailable)
    && String(evidence.batchCode || '').trim().length >= 2
    && String(evidence.responsiblePersonName || '').trim().length >= 2
  if (!hasCoreEvidence) return false
  if (!isCosmeticsCategory(product.category, product.productType)) return true

  return Boolean(evidence.safetyDocumentationAvailable)
    && String(evidence.expiryOrPao || '').trim().length >= 2
}

const isSafeLegacyImageUrl = (value) => {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:') return false
    const host = url.hostname.toLowerCase()
    return host === 'res.cloudinary.com'
  } catch {
    return false
  }
}

// Only reprocess existing hosted product photos. Legacy stock images need replacement.
router.post('/products/image-processing/backfill', protect, admin, async (req, res) => {
  try {
    const limit = Math.min(25, Math.max(1, Number.parseInt(req.body.limit, 10) || 25))
    const products = await Product.find({
      image: { $type: 'string', $ne: '' },
      'imageProcessing.sourcePublicId': { $in: [null, ''] }
    }).sort({ createdAt: 1 }).limit(limit)

    let queued = 0
    let skipped = 0
    for (const product of products) {
      const originalImageUrl = product.image
      if (!isSafeLegacyImageUrl(originalImageUrl)) {
        skipped += 1
        continue
      }

      const uploaded = await cloudinary.uploader.upload(originalImageUrl, {
        folder: 'glory-store/products/legacy',
        resource_type: 'image',
        eager: buildEagerTransformations(),
        eager_async: true
      })
      product.image = uploaded.secure_url
      product.imageProcessing = buildImageProcessingRecord(cloudinary, {
        originalImageUrl,
        sourcePublicId: uploaded.public_id,
        presentationBackground: product.imageProcessing?.presentationBackground || 'white',
        processingStatus: 'processing'
      })
      await product.save()
      queued += 1
    }

    await recordAudit(req, {
      action: 'legacy_product_images_queued',
      entityType: 'product_image',
      entityId: req.user._id,
      summary: `Queued ${queued} legacy product image${queued === 1 ? '' : 's'} for Glory Optimised processing; skipped ${skipped}.`
    })
    res.json({ queued, skipped, scanned: products.length })
  } catch (error) {
    res.status(500).json({ message: 'Legacy image optimisation could not be queued.' })
  }
})


// GET ALL USERS - GET /api/admin/users
router.get('/users', protect, admin, async (req, res) => {
  try {
    const users = await User.find({})
      .select('-password -emailVerification -twoFactor -authSessions')
      .sort({ createdAt: -1 })
    res.json(users)
  } catch (error) {
    res.status(500).json({ message: error.message })
  }
})

// DELETE USER - DELETE /api/admin/users/:id
router.delete('/users/:id', protect, admin, async (req, res) => {
  try {
    if (req.params.id === req.user._id.toString()) {
      return res.status(400).json({ message: 'You cannot delete your own administrator account' })
    }
    const target = await User.findById(req.params.id).select('isSeller')
    if (!target) return res.status(404).json({ message: 'User not found' })
    if (await hasOpenFraudCase(target._id)) {
      return res.status(409).json({ message: 'An open fraud case involves this account. Handle the request through the privacy review process.' })
    }
    if (target.isSeller) {
      return res.status(409).json({ message: 'Seller deletion requires privacy review to reconcile verification and marketplace records.' })
    }
    const orderCount = await Order.countDocuments({ buyer: req.params.id })
    if (orderCount > 0) {
      return res.status(409).json({ message: 'This account has order records and must be handled through the privacy workflow' })
    }
    const user = await User.findOneAndDelete({ _id: target._id, isSeller: { $ne: true } })
    if (!user) {
      return res.status(404).json({ message: 'User not found' })
    }
    await recordAudit(req, {
      action: 'user_deleted', entityType: 'user', entityId: req.params.id,
      summary: `Deleted account ${user.email}`
    })
    res.json({ message: 'User deleted successfully' })
  } catch (error) {
    res.status(500).json({ message: error.message })
  }
})

// MAKE USER ADMIN - PUT /api/admin/users/:id/makeadmin
router.put('/users/:id/makeadmin', protect, superAdmin, async (req, res) => {
  try {
    const user = await User.findById(req.params.id)
    if (!user) {
      return res.status(404).json({ message: 'User not found' })
    }
    if (user.verificationReviewerAccount) return res.status(409).json({ message: 'Use a separate account for global administration.' })
    user.isAdmin = true
    await user.save()
    await recordAudit(req, {
      action: 'administrator_granted', entityType: 'user', entityId: user._id.toString(),
      summary: `Administrator role granted to ${user._id}`
    })
    res.json({ message: 'User is now an admin' })
  } catch (error) {
    res.status(500).json({ message: error.message })
  }
})

// MAKE USER SELLER - PUT /api/admin/users/:id/makeseller
router.put('/users/:id/makeseller', protect, admin, async (req, res) => {
  try {
    const user = await User.findById(req.params.id)
    if (!user) {
      return res.status(404).json({ message: 'User not found' })
    }
    if (user.verificationReviewerAccount) return res.status(409).json({ message: 'Use a separate seller account.' })
    user.isSeller = true
    await user.save()
    await recordAudit(req, {
      action: 'seller_granted', entityType: 'seller', entityId: user._id.toString(),
      summary: `Seller role granted to ${user._id}`
    })
    res.json({ message: 'User is now a seller' })
  } catch (error) {
    res.status(500).json({ message: error.message })
  }
})

// GET ALL ORDERS - GET /api/admin/orders
router.get('/orders', protect, admin, async (req, res) => {
  try {
    const orders = await Order.find({}).populate('buyer', 'name email').sort({ createdAt: -1 })
    res.json(orders)
  } catch (error) {
    res.status(500).json({ message: error.message })
  }
})

// GET DASHBOARD STATS - GET /api/admin/stats
router.get('/stats', protect, admin, async (req, res) => {
  try {
    const totalUsers = await User.countDocuments()
    const totalProducts = await Product.countDocuments()
    const pendingProducts = await Product.countDocuments({ approvalStatus: 'pending' })
    const approvedProducts = await Product.countDocuments({ approvalStatus: 'approved' })
    const rejectedProducts = await Product.countDocuments({ approvalStatus: 'rejected' })
    const pendingSellers = await User.countDocuments({
      isSeller: true,
      'sellerProfile.verificationStatus': 'pending'
    })
    const verifiedSellers = await User.countDocuments({
      isSeller: true,
      'sellerProfile.verificationStatus': 'verified'
    })
    const totalOrders = await Order.countDocuments()
    const cancellationRequests = await Order.countDocuments({ status: 'CancellationRequested' })
    const activeDisputes = await Order.countDocuments({ 'dispute.status': { $in: ['Open', 'UnderReview'] } })
    const lowStockProducts = await Product.countDocuments({
      approvalStatus: 'approved',
      $expr: { $lte: ['$countInStock', '$lowStockThreshold'] }
    })
    const privacyRequests = await User.countDocuments({ 'privacy.deletionStatus': 'pending' })
    const marketplaceMoney = await Order.aggregate([
      { $match: { isPaid: true } },
      {
        $group: {
          _id: null,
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
      { $match: { isSeller: true, 'sellerProfile.activationStatus': 'paid' } },
      {
        $group: {
          _id: null,
          sellerActivationRevenuePence: { $sum: '$sellerProfile.activationAmountPence' }
        }
      }
    ])
    const paidOrders = marketplaceMoney[0] || {}
    const sellerActivationRevenuePence = activationMoney[0]?.sellerActivationRevenuePence || 0
    const grossMerchandiseValuePence = paidOrders.grossMerchandiseValuePence || 0
    const platformCommissionPence = paidOrders.platformCommissionPence || 0
    const firstDay = new Date()
    firstDay.setUTCHours(0, 0, 0, 0)
    firstDay.setUTCDate(firstDay.getUTCDate() - 29)
    const analytics = await PageView.aggregate([
      { $match: { day: { $gte: firstDay } } },
      { $group: { _id: '$page', count: { $sum: '$count' } } },
      { $sort: { count: -1 } }
    ]).catch(() => null)

    res.json({
      totalUsers,
      totalProducts,
      pendingProducts,
      approvedProducts,
      rejectedProducts,
      pendingSellers,
      verifiedSellers,
      totalOrders,
      pageViews30Days: analytics?.reduce((sum, page) => sum + page.count, 0) ?? null,
      cancellationRequests,
      activeDisputes,
      lowStockProducts,
      privacyRequests,
      totalRevenue: grossMerchandiseValuePence / 100,
      grossMerchandiseValuePence,
      platformCommissionPence,
      processorFeePence: paidOrders.processorFeePence || 0,
      platformNetPence: paidOrders.platformNetPence || 0,
      sellerActivationRevenuePence,
      platformFeesCollectedPence: platformCommissionPence + sellerActivationRevenuePence
    })
  } catch (error) {
    res.status(500).json({ message: error.message })
  }
})

// GET ALL PRODUCTS - GET /api/admin/products
router.get('/products', protect, admin, async (req, res) => {
  try {
    const products = await Product.find({})
      .populate('seller', 'name email sellerProfile')
      .sort({ createdAt: -1 })
      .lean()
    res.json(products)
  } catch (error) {
    res.status(500).json({ message: error.message })
  }
})

// REVIEW PRODUCT - PUT /api/admin/products/:id/status
router.put('/products/:id/status', protect, admin, async (req, res) => {
  try {
    const { approvalStatus, rejectionReason = '' } = req.body
    const brandAuthorisationChecked = req.body.brandAuthorisationChecked === true
    const allowedStatuses = ['pending', 'approved', 'rejected']

    if (!allowedStatuses.includes(approvalStatus)) {
      return res.status(400).json({ message: 'Invalid product status' })
    }

    if (String(rejectionReason).length > 500) {
      return res.status(400).json({ message: 'Rejection note must be 500 characters or less' })
    }

    const product = await Product.findById(req.params.id)
    if (!product) {
      return res.status(404).json({ message: 'Product not found' })
    }

    if (approvalStatus === 'approved') {
      const marketplace = getMarketplaceConfig(product.marketCode)
      const productSeller = await User.findById(product.seller).select(
        'isAdmin isSeller isEmailVerified twoFactor.enabled sellerProfile.verificationStatus sellerProfile.activationStatus'
      )
      const sellerCanPublish = productSeller?.isAdmin || (productSeller
        && productSeller.isSeller
        && productSeller.isEmailVerified !== false
        && productSeller.twoFactor?.enabled
        && productSeller.sellerProfile?.verificationStatus === 'verified'
        && (!marketplace.sellerActivationRequired
          || canSellAfterActivation(await getSellerActivationStatus(productSeller, marketplace))))

      if (!sellerCanPublish) {
        return res.status(400).json({
          message: 'Verify the seller, activation fee, email and two-factor authentication before approving this listing.'
        })
      }

      if (!productSeller?.isAdmin && !hasListingEvidence(product)) {
        return res.status(400).json({
          message: 'Review the listing evidence, packaging photos and seller declaration before approving this listing.'
        })
      }
    }

    product.approvalStatus = approvalStatus
    product.reviewedAt = new Date()
    product.rejectionReason = approvalStatus === 'rejected' ? rejectionReason : ''
    product.approvedAt = approvalStatus === 'approved' ? new Date() : undefined
    product.listingEvidence = product.listingEvidence || {}
    if (approvalStatus === 'approved') {
      product.listingEvidence.status = 'reviewed'
      product.listingEvidence.reviewedAt = new Date()
      product.listingEvidence.brandAuthorisationStatus = brandAuthorisationChecked
        ? 'authorised'
        : 'not_reviewed'
    } else if (approvalStatus === 'rejected') {
      product.listingEvidence.status = 'rejected'
      product.listingEvidence.reviewedAt = new Date()
    }

    const updatedProduct = await product.save()
    if (product.seller) await enforceSellerPlanVisibility(product.seller)
    await recordAudit(req, {
      action: `product_${approvalStatus}`,
      entityType: 'product',
      entityId: product._id.toString(),
      summary: `${product.name} marked ${approvalStatus}${rejectionReason ? `: ${rejectionReason}` : ''}`
    })
    const populatedProduct = await updatedProduct.populate('seller', 'name email sellerProfile')
    res.json(populatedProduct)
  } catch (error) {
    res.status(500).json({ message: error.message })
  }
})

// REVIEW SELLER - PUT /api/admin/users/:id/seller-status
router.put('/users/:id/seller-status', protect, admin, async (req, res) => {
  try {
    if (String(req.user._id) === req.params.id.toLowerCase()) {
      return res.status(403).json({ message: 'Another administrator must review your seller application.' })
    }
    const { verificationStatus, verificationNote = '' } = req.body
    const allowedStatuses = ['incomplete', 'pending', 'verified', 'rejected']

    if (!allowedStatuses.includes(verificationStatus)) {
      return res.status(400).json({ message: 'Invalid seller verification status' })
    }

    if (String(verificationNote).length > 500) {
      return res.status(400).json({ message: 'Verification note must be 500 characters or less' })
    }

    const user = await User.findById(req.params.id).select('-password -emailVerification')
    if (!user) {
      return res.status(404).json({ message: 'User not found' })
    }

    if (user.verificationReviewerAccount) return res.status(409).json({ message: 'Use a separate seller account.' })
    if (verificationStatus === 'verified') {
      if (!hasVerifiedSellerIdentity(user.sellerProfile)) {
        return res.status(400).json({
          message: 'Complete the hosted identity check before approving this seller.'
        })
      }
      const evidence = getSellerReviewEvidence(user.sellerProfile)
      if (evidence.unapproved.length || evidence.rejected.length) {
        return res.status(400).json({ message: 'Approve all required documents before verifying this seller.' })
      }
      if (!canCompleteSellerReview(user, evidence)) {
        return res.status(400).json({ message: 'The seller must complete account security, store details, and submit their application for review.' })
      }
    }

    user.$where = { updatedAt: user.updatedAt }
    user.isSeller = true
    user.sellerProfile.verificationStatus = verificationStatus
    user.sellerProfile.verificationNote = verificationStatus === 'rejected' ? verificationNote : ''
    user.sellerProfile.reviewedAt = new Date()
    user.sellerProfile.auditTrail.push({
      action: `seller_${verificationStatus}`,
      note: verificationNote,
      actor: req.user._id
    })

    if (verificationStatus === 'pending' && !user.sellerProfile.submittedAt) {
      user.sellerProfile.submittedAt = new Date()
    }

    const updatedUser = await user.save()
    await recordAudit(req, {
      action: `seller_${verificationStatus}`,
      entityType: 'seller',
      entityId: user._id.toString(),
      summary: `${user.email} marked ${verificationStatus}${verificationNote ? `: ${verificationNote}` : ''}`
    })
    res.json(updatedUser.toJSON())
  } catch (error) {
    if (['DocumentNotFoundError', 'VersionError'].includes(error.name)) {
      return res.status(409).json({ message: 'The application changed during review. Refresh and try again.' })
    }
    res.status(500).json({ message: error.message })
  }
})

router.get('/users/:id/documents/:documentId', protect, admin, async (req, res) => {
  try {
    const user = await User.findById(req.params.id)
    const document = user?.sellerProfile?.documents?.id(req.params.documentId)
    if (!document) return res.status(404).json({ message: 'Verification document not found' })
    if (databaseEvidenceId(document.publicId)) {
      return res.set('Cache-Control', 'private, no-store').json({ url: `${req.baseUrl}${req.path}/file` })
    }

    const format = document.resourceType === 'raw' && document.publicId.endsWith('.pdf')
      ? undefined
      : document.format || (document.mimeType === 'application/pdf' ? 'pdf' : 'jpg')
    const url = cloudinary.utils.private_download_url(document.publicId, format, {
      type: 'authenticated',
      resource_type: document.resourceType,
      expires_at: Math.floor(Date.now() / 1000) + 300,
      attachment: true
    })
    res.json({ url, expiresIn: 300 })
  } catch (error) {
    res.status(500).json({ message: error.message })
  }
})

router.get('/users/:id/documents/:documentId/file', protect, admin, async (req, res, next) => {
  try {
    const user = await User.findById(req.params.id)
    const document = user?.sellerProfile?.documents?.id(req.params.documentId)
    const fileId = databaseEvidenceId(document?.publicId)
    const file = fileId && await SellerEvidenceFile.findOne({ _id: fileId, seller: user._id }).select('+content')
    if (!file) return res.status(404).json({ message: 'Verification document not found' })

    const extension = document.mimeType === 'application/pdf' ? 'pdf' : 'webp'
    res.attachment(`seller-evidence.${extension}`)
    res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' })
    return res.send(file.content)
  } catch (error) {
    return next(error)
  }
})

router.put('/users/:id/documents/:documentId', protect, admin, async (req, res) => {
  try {
    if (String(req.user._id) === req.params.id.toLowerCase()) {
      return res.status(403).json({ message: 'Another administrator must review your seller documents.' })
    }
    const status = String(req.body.status || '')
    const note = String(req.body.note || '').trim()
    if (!['approved', 'rejected'].includes(status)) {
      return res.status(400).json({ message: 'Document status must be approved or rejected' })
    }
    if (note.length > 500) return res.status(400).json({ message: 'Review note is too long' })

    const user = await User.findById(req.params.id)
    const document = user?.sellerProfile?.documents?.id(req.params.documentId)
    if (!document) return res.status(404).json({ message: 'Verification document not found' })

    if (document.status === 'rejected' && status === 'approved') {
      return res.status(409).json({ message: 'The seller needs to upload a replacement for this rejected document.' })
    }
    user.$where = { updatedAt: user.updatedAt }
    if (document.type === 'address' && status === 'approved') {
      if (req.body.confirmedMarketCode !== user.sellerProfile.marketCode) {
        return res.status(400).json({ message: 'Confirm that the address evidence matches the seller’s current marketplace country.' })
      }
      user.$where = { ...user.$where, 'sellerProfile.marketCode': user.sellerProfile.marketCode }
    }
    document.status = status
    document.note = note
    document.reviewedAt = new Date()
    document.reviewedBy = req.user._id
    const requiredDocument = getRequiredSellerDocumentTypes(user.sellerProfile).includes(document.type)
    if (status === 'rejected' && (requiredDocument || (document.type === 'identity' && !hasVerifiedSellerIdentity(user.sellerProfile)))) {
      user.sellerProfile.verificationStatus = 'rejected'
      user.sellerProfile.verificationNote = ''
      user.sellerProfile.reviewedAt = document.reviewedAt
    }
    const verified = canCompleteSellerReview(user)
    if (verified) completeSellerReview(user.sellerProfile, req.user._id)
    user.sellerProfile.auditTrail.push({
      action: `document_${status}`,
      note: `${document.type}${note ? `: ${note}` : ''}`,
      actor: req.user._id
    })
    await user.save()
    await recordAudit(req, {
      action: `document_${status}`,
      entityType: 'document',
      entityId: document._id.toString(),
      summary: `${document.type} document for ${user.email} marked ${status}${note ? `: ${note}` : ''}`
    })
    if (verified) await recordAudit(req, {
      action: 'seller_verified',
      entityType: 'seller',
      entityId: user._id.toString(),
      summary: 'Seller verified after required evidence approval.'
    })
    res.json(user.toJSON())
  } catch (error) {
    if (['DocumentNotFoundError', 'VersionError'].includes(error.name)) {
      return res.status(409).json({ message: 'The application changed during review. Refresh and try again.' })
    }
    res.status(500).json({ message: error.message })
  }
})

router.put('/orders/:id/cancellation', protect, admin, async (req, res) => {
  const session = await mongoose.startSession()
  try {
    const decision = String(req.body.decision || '')
    const note = String(req.body.note || '').trim().slice(0, 500)
    const providerReference = String(req.body.providerReference || '').trim().slice(0, 160)
    if (!['approve', 'reject'].includes(decision)) {
      return res.status(400).json({ message: 'Decision must be approve or reject' })
    }
    if (decision === 'approve' && providerReference.length < 3) {
      return res.status(400).json({ message: 'Confirm the payment-provider refund reference before approving' })
    }

    let updatedOrder
    await session.withTransaction(async () => {
      const order = await Order.findById(req.params.id).session(session)
      if (!order) throw Object.assign(new Error('Order not found'), { statusCode: 404 })
      if (order.status !== 'CancellationRequested') {
        throw Object.assign(new Error('This order has no active cancellation request'), { statusCode: 409 })
      }

      if (decision === 'approve') {
        await releaseOrderInventory(order, session)
        const remaining = Math.max(0, Number(order.totalPrice) - Number(order.refundedAmount || 0))
        if (remaining > 0) {
          recordConfirmedRefund(order, {
            amount: remaining, providerReference,
            reason: note || order.cancellationReason, recordedBy: req.user._id
          })
        }
        order.status = 'Cancelled'
        order.cancelledAt = new Date()
        order.orderItems.forEach(item => { item.fulfillmentStatus = 'Cancelled' })
      } else {
        order.refundStatus = 'Rejected'
        aggregateOrderStatus(order)
        order.supportNotes.push({
          author: req.user._id,
          authorRole: 'admin',
          message: note || 'The cancellation request was reviewed and declined.',
          visibility: 'participants'
        })
      }
      updatedOrder = await order.save({ session })
    })

    await recordAudit(req, {
      action: decision === 'approve' ? 'cancellation_approved' : 'cancellation_rejected',
      entityType: 'order',
      entityId: req.params.id,
      summary: `Cancellation ${decision}d${note ? `: ${note}` : ''}`
    })
    const populated = await updatedOrder.populate('buyer', 'name email')
    await sendOrderStatusEmail({ order: populated, status: decision === 'approve' ? 'Cancellation and refund confirmed' : 'Cancellation request declined' })
    res.json(populated)
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : 'Unable to resolve cancellation' })
  } finally {
    await session.endSession()
  }
})

router.put('/orders/:id/dispute', protect, admin, async (req, res) => {
  try {
    const status = String(req.body.status || '')
    const resolution = String(req.body.resolution || '').trim().slice(0, 1000)
    const refundAmount = Number(req.body.refundAmount || 0)
    const providerReference = String(req.body.providerReference || '').trim().slice(0, 160)
    if (!['UnderReview', 'Resolved', 'Closed'].includes(status)) {
      return res.status(400).json({ message: 'Choose a valid dispute status' })
    }
    if (['Resolved', 'Closed'].includes(status) && resolution.length < 5) {
      return res.status(400).json({ message: 'Add a clear resolution before closing the dispute' })
    }

    const order = await Order.findById(req.params.id).populate('buyer', 'name email')
    if (!order || !order.dispute?.openedAt) return res.status(404).json({ message: 'Dispute not found' })
    if (refundAmount > 0) {
      recordConfirmedRefund(order, {
        amount: refundAmount, providerReference,
        reason: resolution, recordedBy: req.user._id
      })
    }
    order.dispute.status = status
    order.dispute.resolution = resolution
    if (['Resolved', 'Closed'].includes(status)) {
      order.dispute.resolvedAt = new Date()
      order.dispute.resolvedBy = req.user._id
    }
    if (resolution) {
      order.supportNotes.push({
        author: req.user._id,
        authorRole: 'admin',
        message: resolution,
        visibility: 'participants'
      })
    }
    await order.save()
    await recordAudit(req, {
      action: `dispute_${status.toLowerCase()}`,
      entityType: 'order',
      entityId: order._id.toString(),
      summary: `${status}${refundAmount ? ` with ${refundAmount.toFixed(2)} refund` : ''}: ${resolution || 'No public resolution yet'}`
    })
    await sendOrderStatusEmail({ order, status: `Dispute ${status.toLowerCase()}` })
    res.json(order)
  } catch (error) {
    res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : 'Unable to update dispute' })
  }
})

router.post('/orders/:id/notes', protect, admin, async (req, res) => {
  try {
    const message = String(req.body.message || '').trim()
    const visibility = req.body.visibility === 'participants' ? 'participants' : 'admin'
    if (message.length < 2 || message.length > 1000) {
      return res.status(400).json({ message: 'Note must be between 2 and 1000 characters' })
    }
    const order = await Order.findById(req.params.id).populate('buyer', 'name email')
    if (!order) return res.status(404).json({ message: 'Order not found' })
    order.supportNotes.push({ author: req.user._id, authorRole: 'admin', message, visibility })
    await order.save()
    await recordAudit(req, {
      action: 'order_note_added', entityType: 'order', entityId: order._id.toString(),
      summary: `${visibility === 'admin' ? 'Private' : 'Participant'} support note added`
    })
    res.status(201).json(order)
  } catch (error) {
    res.status(500).json({ message: 'Unable to add support note' })
  }
})

router.get('/audit', protect, admin, async (req, res) => {
  try {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1)
    const limit = Math.min(100, Math.max(10, Number.parseInt(req.query.limit, 10) || 50))
    const query = req.query.action ? { action: String(req.query.action).slice(0, 100) } : {}
    const [items, total] = await Promise.all([
      AuditLog.find(query)
        .populate('actor', 'name email')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      AuditLog.countDocuments(query)
    ])
    res.json({ items, pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) } })
  } catch (error) {
    res.status(500).json({ message: 'Unable to load audit history' })
  }
})

router.get('/promotions', protect, admin, async (req, res) => {
  try {
    const query = {}
    if (req.query.market) query.marketCode = String(req.query.market).trim().toUpperCase()
    if (req.query.reviewStatus) query.creativeReviewStatus = String(req.query.reviewStatus).trim().toLowerCase()
    const promotions = await Promotion.find(query)
      .populate('seller', 'name email sellerProfile.brandName sellerProfile.storeName sellerProfile.verificationStatus')
      .populate('listing', 'name image brand category approvalStatus marketCode currency')
      .sort({ createdAt: -1 })
      .limit(100)
    res.json(promotions)
  } catch (error) {
    res.status(500).json({ message: 'Unable to load promotion reviews.' })
  }
})

router.put('/promotions/:id/creative-review', protect, admin, async (req, res) => {
  try {
    const decision = String(req.body.decision || '').trim().toLowerCase()
    const note = String(req.body.note || '').trim()
    if (!['approved', 'rejected'].includes(decision)) {
      return res.status(400).json({ message: 'Choose approved or rejected.' })
    }
    if (note.length > 300) return res.status(400).json({ message: 'Review note must be 300 characters or less.' })

    if (typeof req.body.replacementUrl === 'string' && req.body.replacementUrl) {
      const match = {
        _id: req.params.id,
        ...paidCampaignWindow(),
        'creativeReplacement.url': req.body.replacementUrl
      }
      const pending = await Promotion.findOne(match)
      if (!pending) return res.status(409).json({ message: 'That replacement changed or the campaign ended. Refresh to review again.' })
      const approved = decision === 'approved'
      const changes = approved ? {
        creativeMediaUrl: pending.creativeReplacement.url,
        creativeType: pending.creativeReplacement.mediaType,
        creativeSafetyDeclared: true,
        creativeReviewStatus: 'approved',
        creativeSafetyReviewedAt: new Date(),
        creativeSafetyReviewedBy: req.user._id,
        creativeReplacementFeedback: ''
      } : { creativeReplacementFeedback: note || 'The replacement was declined. Your previous creative remains in place.' }
      const updated = await Promotion.findOneAndUpdate({
        ...match, endsAt: { $gt: new Date() }
      }, { $set: changes, $unset: { creativeReplacement: 1 } }, { new: true })
      if (!updated) return res.status(409).json({ message: 'That replacement changed or the campaign ended.' })
      await recordAudit(req, {
        action: `campaign_replacement_${decision}`,
        entityType: 'promotion',
        entityId: String(updated._id),
        summary: `Campaign image or video replacement ${decision}`
      })
      return res.json({ message: approved ? 'Replacement approved.' : 'Replacement rejected.', promotion: updated })
    }

    const promotion = await Promotion.findOne({
      _id: req.params.id,
      status: 'pending_review',
      creativeReviewStatus: 'pending'
    })
    if (!promotion) return res.status(404).json({ message: 'Pending campaign not found.' })
    if (decision === 'approved' && !promotion.creativeSafetyDeclared) {
      return res.status(409).json({ message: 'This creative is missing the seller safety declaration and cannot be approved.' })
    }

    promotion.creativeReviewStatus = decision
    promotion.creativeReviewNote = note
    if (decision === 'approved') {
      promotion.creativeSafetyReviewedAt = new Date()
      promotion.creativeSafetyReviewedBy = req.user._id
    }
    promotion.status = decision === 'approved' ? 'approved_for_payment' : 'cancelled'
    if (decision === 'rejected') promotion.failureReason = note || 'Campaign creative did not meet Glory advertising requirements.'
    await promotion.save()
    await recordAudit(req, {
      action: `${promotion.placement}_${decision}`,
      entityType: 'promotion',
      entityId: promotion._id.toString(),
      summary: `${decision === 'approved' ? 'Approved for payment' : 'Rejected'}: ${promotion.creativeHeadline}`
    })
    res.json({
      message: decision === 'approved'
        ? 'Creative approved. The seller can now pay and schedule the campaign.'
        : 'Creative rejected before payment.',
      promotion
    })
  } catch (error) {
    res.status(500).json({ message: 'Unable to review this campaign.' })
  }
})

// DELETE PRODUCT - DELETE /api/admin/products/:id
router.delete('/products/:id', protect, admin, async (req, res) => {
  try {
    const product = await Product.findByIdAndDelete(req.params.id)
    if (!product) {
      return res.status(404).json({ message: 'Product not found' })
    }
    res.json({ message: 'Product deleted successfully' })
  } catch (error) {
    res.status(500).json({ message: error.message })
  }
})

module.exports = router
