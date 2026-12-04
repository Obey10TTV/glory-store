const express = require('express')
const { protect } = require('../middleware/auth')

const router = express.Router()
const messagingUnavailable = (req, res) => res.status(410).json({
  message: 'Buyer and seller messaging is unavailable. Contact Glory support for help.'
})

router.get('/', protect, messagingUnavailable)
router.post('/', protect, messagingUnavailable)
router.get('/:id', protect, messagingUnavailable)
router.post('/:id/messages', protect, messagingUnavailable)
router.patch('/:id/close', protect, messagingUnavailable)
router.post('/:id/transaction-confirmation', protect, messagingUnavailable)

module.exports = router
