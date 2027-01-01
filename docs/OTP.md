# KIEN OTP rollout

## Setup
1. MSG91: create a 6-digit OTP template using the approved DLT sender/header and content template. Match the exact approved SMS text and use the MSG91 OTP variable. Copy the MSG91 OTP template ID (not the DLT content ID).
2. On the backend host, edit .env securely. Set MSG91_AUTH_KEY, MSG91_OTP_TEMPLATE_ID, and a new independent OTP_HMAC_SECRET generated using openssl rand -hex 32. Resend must be configured for email OTP. Never put these credentials into Pages or GitHub.
3. Keep AUTH_OTP_ENABLED=false while installing the migration and deploying both backend and frontend. Check the production health route and /api/v1/auth/methods. Configuration flags do not prove actual delivery.
4. Enable AUTH_OTP_ENABLED=true only after Pages has deployed the new UI. Restart PM2, then perform real SMS/email tests with consenting internal test recipients. Admin login still uses password only. Customer legacy login and registration are blocked when OTP is enabled.
5. Verify mobile signup (name only), mobile return login, email/password then email OTP, existing customer phone linking, and the /connect portal with a delivered paid test order. Confirm wrong/replayed codes fail and access is restricted to purchased products. Review moderation is unchanged.

## Design
- All phones normalized to +91; existing unverified contact numbers are never trusted as login identities. Email customers link a verified phone in account settings.
- Phone-only customer email is NULL; order checkout requires a valid email and stores it on the order, not as an unverified login identity.
- OTP is six digits, lives five minutes, five failed checks maximum; resend cooldown one minute and five sends per recipient per hour. Provider acceptance is not a delivery receipt. Codes are HMAC-hashed and only valid for the intended purpose. Scoped Connect proofs expire in 15 minutes, never grant an account token, and permit only delivered, paid/partially-refunded orders linked to a customer and active purchased products.
- Prior unexpired customer sessions remain valid. The rollout flag is off by default for compatibility. Switching it off restores legacy email authentication, but mobile-only customers cannot sign in while OTP is disabled. Do not use that rollback casually after enrolling real users. Keep a backup; do not reverse nullable email migration once phone-only accounts exist.
- Test suite substitutes provider delivery with a local capture and never sends real SMS.
