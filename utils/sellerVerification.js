const SELLER_DOCUMENT_KINDS = Object.freeze({
  identity: [
    'passport',
    'national_id',
    'biometric_residence_permit',
    'driving_licence',
    'other_government_id'
  ],
  business: [
    'company_registration',
    'sole_trader_declaration',
    'marketplace_reseller_document',
    'other_business_document'
  ],
  tax: [
    'tax_registration',
    'vat_registration',
    'tax_status_declaration'
  ],
  address: [
    'utility_bill',
    'bank_statement',
    'government_letter',
    'other_address_document'
  ],
  insurance: [
    'public_liability',
    'product_liability',
    'other_insurance_document'
  ]
})

const SELLER_DOCUMENT_TYPES = Object.freeze(Object.keys(SELLER_DOCUMENT_KINDS))

const getRequiredSellerDocumentTypes = (sellerProfile = {}) => {
  const required = ['business', 'address']
  if (sellerProfile.taxStatus === 'registered') required.push('tax')
  return required
}

const hasVerifiedSellerIdentity = (sellerProfile = {}) => (
  sellerProfile.identityVerification?.status === 'verified'
  || (sellerProfile.documents || []).some(document => (
    document.type === 'identity' && document.status === 'approved'
  ))
)

const isSellerProfileComplete = (profile = {}) => (
  String(profile.brandName || '').trim().length >= 2
  && ['storeName', 'businessEmail', 'phone', 'city', 'province']
    .every(field => String(profile[field] || '').trim().length > 0)
)

const getSellerReviewEvidence = (profile = {}) => {
  const documents = profile.documents || []
  const requiredTypes = getRequiredSellerDocumentTypes(profile)
  return {
    missing: requiredTypes.filter(type => !documents.some(document => document.type === type)),
    unapproved: requiredTypes.filter(type => !documents.some(document => document.type === type && document.status === 'approved')),
    rejected: requiredTypes.filter(type => documents.some(document => document.type === type && document.status === 'rejected')),
    hasReplacement: documents.some(document => requiredTypes.includes(document.type) && document.uploadedAt > profile.reviewedAt)
  }
}

const canCompleteSellerReview = (user, evidence = getSellerReviewEvidence(user.sellerProfile)) => (
  user.isSeller && user.isEmailVerified !== false && Boolean(user.twoFactor?.enabled)
  && user.sellerProfile?.verificationStatus === 'pending' && Boolean(user.sellerProfile.submittedAt)
  && isSellerProfileComplete(user.sellerProfile) && hasVerifiedSellerIdentity(user.sellerProfile)
  && !evidence.rejected.length && !evidence.unapproved.length
)

const completeSellerReview = (profile, actor) => {
  profile.verificationStatus = 'verified'
  profile.verificationNote = ''
  profile.reviewedAt = new Date()
  profile.auditTrail.push({ action: 'seller_verified', note: 'Required seller evidence approved.', actor })
}

const hasApprovedSellerProfile = profile => Boolean(
  profile?.verificationStatus === 'verified'
  && String(profile.brandName || '').trim().length >= 2
  && hasVerifiedSellerIdentity(profile)
)

const isValidSellerDocumentKind = (type, kind) => (
  SELLER_DOCUMENT_KINDS[type]?.includes(kind) || false
)

module.exports = {
  SELLER_DOCUMENT_KINDS,
  SELLER_DOCUMENT_TYPES,
  getRequiredSellerDocumentTypes,
  getSellerReviewEvidence,
  isSellerProfileComplete,
  canCompleteSellerReview,
  completeSellerReview,
  hasVerifiedSellerIdentity,
  hasApprovedSellerProfile,
  isValidSellerDocumentKind
}
