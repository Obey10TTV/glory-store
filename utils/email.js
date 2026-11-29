const nodemailer = require('nodemailer')
const { logger } = require('../middleware/logger')

let transporter
let transporterSignature

const getEmailTransportConfig = (env = process.env) => {
  const resendApiKey = String(env.RESEND_API_KEY || '').trim()
  const from = String(env.EMAIL_FROM || env.SMTP_FROM || '').trim()

  if (resendApiKey) {
    return {
      provider: 'resend',
      from,
      apiKey: resendApiKey
    }
  }

  const host = String(env.SMTP_HOST || '').trim()
  const port = Number(env.SMTP_PORT)
  const user = String(env.SMTP_USER || '').trim()
  const pass = String(env.SMTP_PASS || '').trim()
  if (!host || !Number.isInteger(port) || !user || !pass) return null

  return {
    provider: 'smtp',
    from: from || user,
    transport: {
      host,
      port,
      secure: env.SMTP_SECURE === 'true',
      auth: { user, pass }
    }
  }
}

const sendResendEmail = async (apiKey, message) => {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ ...message, to: [message.to] }),
    redirect: 'error',
    signal: AbortSignal.timeout(10000)
  })

  // Provider responses can include recipient details. Keep those out of logs.
  await response.body?.cancel()
  if (!response.ok) throw new Error(`Resend email request failed (HTTP ${response.status})`)
}

const getTransporter = () => {
  const config = getEmailTransportConfig()
  if (!config?.from) return null

  if (config.provider === 'resend') {
    return {
      mailer: { sendMail: (message) => sendResendEmail(config.apiKey, message) },
      from: config.from
    }
  }

  const signature = JSON.stringify(config.transport)
  if (!transporter || transporterSignature !== signature) {
    transporter = nodemailer.createTransport(config.transport)
    transporterSignature = signature
  }

  return { mailer: transporter, from: config.from }
}

const purposeLabels = {
  'verify-email': 'Verify your Glory account',
  'login-2fa': 'Your Glory sign-in code',
  'enable-2fa': 'Confirm two-factor authentication',
  'disable-2fa': 'Confirm two-factor authentication changes',
  'recovery-2fa': 'Confirm new Glory recovery codes'
}

const sendOtpEmail = async ({ to, code, purpose = 'verify-email' }) => {
  const emailTransport = getTransporter()
  const subject = purposeLabels[purpose] || 'Your Glory verification code'

  if (!emailTransport?.mailer || !emailTransport.from) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('Email service is not configured')
    }

    logger.warn({
      type: 'DEV_OTP',
      purpose,
      to,
      code,
      message: 'Email is not configured. This code is logged for local development only.'
    })
    return
  }

  await emailTransport.mailer.sendMail({
    from: emailTransport.from,
    to,
    subject,
    text: `Your Glory verification code is ${code}. It expires in 10 minutes. If you did not request this, you can ignore this email.`,
    html: `
      <div style="font-family: Arial, sans-serif; color: #111; line-height: 1.6;">
        <h2 style="margin: 0 0 12px;">${subject}</h2>
        <p>Your Glory verification code is:</p>
        <p style="font-size: 28px; font-weight: 700; letter-spacing: 6px; margin: 16px 0;">${code}</p>
        <p>This code expires in 10 minutes. If you did not request it, you can ignore this email.</p>
      </div>
    `
  })
}

const sendPasswordResetEmail = async ({ to, link }) => {
  const transport = getTransporter()
  if (!transport) throw new Error('Email service is not configured')
  await transport.mailer.sendMail({
    from: transport.from,
    to,
    subject: 'Reset your Glory password',
    text: `Use this link to set a new Glory password. It expires in 30 minutes and can only be used once.\n\n${link}\n\nIf you did not request a reset, you can ignore this email.`
  })
}

const sendOrderStatusEmail = async ({ order, status, trackingNumber = '' }) => {
  const to = order.buyer?.email
  if (!to) return
  const emailTransport = getTransporter()
  if (!emailTransport?.mailer || !emailTransport.from) {
    logger.info({ type: 'ORDER_EMAIL_SKIPPED', orderId: order._id, status })
    return
  }

  const orderNumber = order._id.toString().slice(-8).toUpperCase()
  const trackingText = trackingNumber ? ` Tracking number: ${trackingNumber}.` : ''
  try {
    await emailTransport.mailer.sendMail({
      from: emailTransport.from,
      to,
      subject: `Glory order #${orderNumber}: ${status}`,
      text: `Your Glory order is now ${status}.${trackingText}`,
      html: `<div style="font-family:Arial,sans-serif;color:#111;line-height:1.6"><h2>Order #${orderNumber}</h2><p>Your order is now <strong>${status}</strong>.</p>${trackingNumber ? `<p>Tracking number: <strong>${trackingNumber}</strong></p>` : ''}</div>`
    })
  } catch (error) {
    logger.error({ type: 'ORDER_EMAIL_FAILED', orderId: order._id, message: error.message })
  }
}

const sendPrivacyRequestEmail = async ({ to, name, action }) => {
  const emailTransport = getTransporter()
  if (!emailTransport?.mailer || !emailTransport.from) {
    logger.info({ type: 'PRIVACY_EMAIL_SKIPPED', to, action })
    return
  }
  const requested = action === 'requested'
  await emailTransport.mailer.sendMail({
    from: emailTransport.from,
    to,
    subject: requested ? 'Glory account deletion request received' : 'Glory account deletion request cancelled',
    text: requested
      ? `Hi ${name}, we received your account deletion request. Your account remains available while the request is reviewed.`
      : `Hi ${name}, your Glory account deletion request has been cancelled.`,
    html: `<div style="font-family:Arial,sans-serif;color:#111;line-height:1.6"><h2>${requested ? 'Deletion request received' : 'Deletion request cancelled'}</h2><p>Hi ${name}, ${requested ? 'we received your account deletion request. Your account remains available while the request is reviewed.' : 'your Glory account deletion request has been cancelled.'}</p></div>`
  })
}

const sendTrustSafetyAlert = async ({ reportId, listingId, reason, priority, triageDueAt }) => {
  const to = String(process.env.TRUST_SAFETY_EMAIL || '').trim()
  const emailTransport = getTransporter()
  if (!to || !emailTransport?.mailer || !emailTransport.from) {
    logger.warn({
      type: 'TRUST_SAFETY_ALERT_SKIPPED',
      reportId,
      priority,
      message: 'Configure TRUST_SAFETY_EMAIL and email delivery before public launch.'
    })
    return false
  }

  await emailTransport.mailer.sendMail({
    from: emailTransport.from,
    to,
    subject: `[${String(priority).toUpperCase()}] Glory listing report requires triage`,
    text: `Report ${reportId} concerns listing ${listingId}. Category: ${reason}. First triage is due by ${new Date(triageDueAt).toISOString()}. Open the protected admin queue to review the evidence.`,
    html: `<div style="font-family:Arial,sans-serif;color:#111;line-height:1.6"><h2>${String(priority).toUpperCase()} listing report</h2><p>Report <strong>${reportId}</strong> concerns listing <strong>${listingId}</strong>.</p><p>Category: ${reason}<br>First triage due: ${new Date(triageDueAt).toISOString()}</p><p>Open the protected Glory admin queue to review the evidence.</p></div>`
  })
  return true
}

module.exports = { getEmailTransportConfig, sendOtpEmail, sendPasswordResetEmail, sendOrderStatusEmail, sendPrivacyRequestEmail, sendTrustSafetyAlert }
