const express = require('express')
const mongoose = require('mongoose')
const Conversation = require('../models/conversation')
const { protect } = require('../middleware/auth')
const { conversationLimiter } = require('../middleware/security')

const router = express.Router()

const populateConversation = (query) => query
  .populate('listing', 'name image price category approvalStatus')
  .populate('buyer', 'name')
  .populate('seller', 'name sellerProfile.storeName sellerProfile.verificationStatus')
  .populate('review', 'status')
  .populate('messages.sender', 'name')

const isParticipant = (conversation, userId) => (
  String(conversation.buyer?._id || conversation.buyer) === String(userId)
  || String(conversation.seller?._id || conversation.seller) === String(userId)
)

const safeConversation = (conversation, userId) => {
  const payload = conversation.toObject ? conversation.toObject() : conversation
  const isSeller = String(payload.seller?._id || payload.seller) === String(userId)
  return {
    ...payload,
    participantRole: isSeller ? 'seller' : 'buyer'
  }
}

const messagingUnavailable = (req, res) => res.status(410).json({ message: 'Buyer and seller messaging is unavailable. Contact Glory support for help.' })

router.post('/', protect, messagingUnavailable)

router.get('/', protect, async (req, res) => {
  try {
    const conversations = await populateConversation(
      Conversation.find({ $or: [{ buyer: req.user._id }, { seller: req.user._id }] })
        .sort({ lastMessageAt: -1 })
        .limit(100)
    )
    const markedRead = conversations.map((conversation) => {
      if (String(conversation.buyer) === String(req.user._id)) conversation.buyerLastReadAt = new Date()
      if (String(conversation.seller) === String(req.user._id)) conversation.sellerLastReadAt = new Date()
      return conversation
    })
    await Promise.all(markedRead.map(conversation => conversation.save()))
    res.json(markedRead.map(conversation => safeConversation(conversation, req.user._id)))
  } catch (error) {
    res.status(500).json({ message: 'Unable to load conversations.' })
  }
})

router.get('/:id', protect, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ message: 'Conversation not found.' })
    }
    const conversation = await populateConversation(Conversation.findById(req.params.id))
    if (!conversation || !isParticipant(conversation, req.user._id)) {
      return res.status(404).json({ message: 'Conversation not found.' })
    }
    if (String(conversation.buyer) === String(req.user._id)) conversation.buyerLastReadAt = new Date()
    if (String(conversation.seller) === String(req.user._id)) conversation.sellerLastReadAt = new Date()
    await conversation.save()
    res.json(safeConversation(conversation, req.user._id))
  } catch (error) {
    res.status(500).json({ message: 'Unable to load this conversation.' })
  }
})

router.post('/:id/messages', protect, messagingUnavailable)

router.patch('/:id/close', protect, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ message: 'Conversation not found.' })
    }
    const conversation = await Conversation.findById(req.params.id)
    if (!conversation || !isParticipant(conversation, req.user._id)) {
      return res.status(404).json({ message: 'Conversation not found.' })
    }
    conversation.status = 'closed'
    await conversation.save()
    const populated = await populateConversation(Conversation.findById(conversation._id))
    res.json(safeConversation(populated, req.user._id))
  } catch (error) {
    res.status(500).json({ message: 'Unable to close this conversation.' })
  }
})

router.post('/:id/transaction-confirmation', protect, conversationLimiter, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ message: 'Conversation not found.' })
    }
    if (req.user.isEmailVerified === false) {
      return res.status(403).json({ message: 'Verify your email before confirming a transaction.' })
    }

    const conversation = await Conversation.findById(req.params.id)
    if (!conversation || !isParticipant(conversation, req.user._id)) {
      return res.status(404).json({ message: 'Conversation not found.' })
    }
    if (conversation.status === 'blocked') {
      return res.status(403).json({ message: 'This conversation is not available.' })
    }

    const buyerHasMessaged = conversation.messages.some(message => String(message.sender) === String(conversation.buyer))
    const sellerHasMessaged = conversation.messages.some(message => String(message.sender) === String(conversation.seller))
    if (!buyerHasMessaged || !sellerHasMessaged) {
      return res.status(400).json({ message: 'Both buyer and seller must participate in the conversation before confirming a transaction.' })
    }

    const isBuyer = String(conversation.buyer) === String(req.user._id)
    if (!isBuyer && !conversation.sellerConfirmedAt && req.body?.paymentChecked !== true) {
      return res.status(400).json({ message: 'Confirm you received payment. For electronic payments, check that payment has cleared in your own bank or payment account.' })
    }
    const confirmationField = isBuyer ? 'buyerConfirmedAt' : 'sellerConfirmedAt'
    const otherConfirmation = isBuyer ? '$sellerConfirmedAt' : '$buyerConfirmedAt'
    const hasOtherConfirmation = { $ne: [{ $ifNull: [otherConfirmation, null] }, null] }
    const now = new Date()
    const updated = await Conversation.updateOne({ _id: conversation._id, status: { $ne: 'blocked' } }, [
      { $set: {
        [confirmationField]: { $ifNull: [`$${confirmationField}`, now] },
        transactionStatus: { $cond: [hasOtherConfirmation, 'confirmed', isBuyer ? 'buyer_confirmed' : 'seller_confirmed'] },
        completedAt: { $cond: [hasOtherConfirmation, { $ifNull: ['$completedAt', now] }, '$$REMOVE'] }
      } }
    ])
    if (!updated.matchedCount) return res.status(403).json({ message: 'This conversation is not available.' })

    const populated = await populateConversation(Conversation.findById(conversation._id))
    res.json(safeConversation(populated, req.user._id))
  } catch (error) {
    res.status(500).json({ message: 'Unable to confirm this transaction.' })
  }
})

module.exports = router
