# Supabase Setup Guide 🗄️

This guide will walk you through setting up Supabase for your Shelf.nu application. Supabase provides our database, authentication, and file storage.

## Prerequisites ✅

- A [Supabase account](https://supabase.com/) (free tier available)
- Access to your `.env` file at the **monorepo root** of your local Shelf.nu project

---

## Step 1: Create Your Supabase Project 🆕

1. **Sign up/Login** to [Supabase](https://supabase.com/)
2. **Click "New Project"**
3. **Choose your organization** (or create one)
4. **Fill in project details:**

   - **Name**: `shelf-nu` (or your preferred name)
   - **Database Password**: Create a strong password (save this! 🔐)
   - **Region**: Choose closest to your location
   - **Pricing Plan**: Free tier works great for development

5. **Click "Create new project"**
6. ⏳ Wait for your project to be ready (usually 1-2 minutes)

---

## Step 2: Get Your Connection Details 🔗

### Database Connection Strings

1. **Click the "Connect" button** in your project header
2. **Select "ORM"** → **"Prisma"**
3. **Copy the connection strings** and update your `.env` (replace `[YOUR-PASSWORD]` with your actual database password):

```bash
# Connection pooling (for app runtime)
DATABASE_URL="postgres://postgres.xxxxx:[YOUR-PASSWORD]@xxx.pooler.supabase.com:6543/postgres?pgbouncer=true"

# Direct connection (for migrations and toast notifications, see notifications.md)
DIRECT_URL="postgres://postgres.xxxxx:[YOUR-PASSWORD]@xxx.supabase.com:5432/postgres"
```

> 💡 **Important**: Replace `[YOUR-PASSWORD]` with your actual database password

### API Keys

1. **Go to Project Settings** → **API keys**
2. **Copy the publishable key** (it starts with `sb_publishable_`), then **create a secret key** (it starts with `sb_secret_`) and copy it
3. **Update your `.env`:**

```bash
SUPABASE_URL="https://your-project-ref.supabase.co"
SUPABASE_ANON_PUBLIC="sb_publishable_..."
SUPABASE_SECRET_KEY="sb_secret_..."
```

> ⚠️ **`SUPABASE_SERVICE_ROLE` is deprecated.** Shelf still accepts the legacy
> `service_role` key when `SUPABASE_SECRET_KEY` is not set, and logs a warning at
> startup. Releases after **2027-02-18** require `SUPABASE_SECRET_KEY`. Supabase
> is retiring the legacy keys too. Upgrading an existing instance? Follow
> [Upgrade to Supabase's new API keys](./upgrading/supabase-api-keys.md).

### Multi-factor authentication (optional)

Shelf offers users an optional authenticator-app (TOTP) second sign-in step. It
needs TOTP switched on in Supabase:

1. **Hosted project:** **Go to Authentication** → **Multi-Factor** and make
   sure **TOTP** is enabled (it is by default).
2. **Local CLI or self-hosted config:** TOTP is off by default. In
   `supabase/config.toml` set `enroll_enabled = true` and
   `verify_enabled = true` under `[auth.mfa.totp]`. Then restart the stack. With
   Docker, set `GOTRUE_MFA_TOTP_ENROLL_ENABLED=true` and
   `GOTRUE_MFA_TOTP_VERIFY_ENABLED=true` on the Auth container.

No paid Supabase feature is needed. See
[Multi-factor authentication](./multi-factor-authentication.md) for how it works
and what to watch when rotating `SESSION_SECRET`.

### Sign-in Rate Limits

Shelf signs people in from its server, so without extra setup Supabase Auth sees
every sign-in attempt as coming from your server's IP. Its per-IP limits then
count everyone together instead of each visitor. To have them count each
visitor:

1. Set `SUPABASE_SECRET_KEY` (above). Supabase ignores the visitor IP on
   requests made with the legacy keys.
2. **Go to Authentication** → **Rate Limits** and turn on **IP Address
   Forwarding** (the `security_sb_forwarded_for_enabled` auth setting).
3. Tell Shelf where the visitor's IP comes from. On Fly.io, Shelf reads
   `Fly-Client-IP`. If your domain is proxied through Cloudflare, that is a
   Cloudflare address, so also add a Transform Rule (**Rules** → **Transform
   Rules** → **Modify Request Header**) that sets `X-Shelf-Proxy-Secret` to a
   random value on every request, and set the same value as
   `CLOUDFLARE_PROXY_SECRET`. Shelf then trusts `CF-Connecting-IP` only on
   requests that carry it. Anywhere else, set `TRUSTED_PROXY_HOPS` to the
   number of reverse proxies in front of Shelf that append to
   `X-Forwarded-For` (usually `1`, for example nginx with
   `$proxy_add_x_forwarded_for`). Shelf then reads the entry your outermost
   proxy added. Without it, Shelf sends no IP, because the rest of that header
   is written by the visitor and a script could put a new address in it on
   every attempt.
   This is only safe when every request reaches Shelf through those proxies.
   Do not expose the app port (3000 by default) directly: bind it to localhost
   or a private network, or firewall it. Otherwise a visitor can connect around
   the proxies and write the entry Shelf reads.

Shelf then sends each visitor's IP to Supabase (`Sb-Forwarded-For`) on
password sign-in, sign-up, one-time codes, password reset and email change.
Review the limits on the same page: people signing in from one office share an
IP.

---

## Step 3: Configure Database Connection Mode 🔧

1. **Go to Project Settings** → **Database**
2. **Find "Connection pooling"** section
3. **Set Mode to "Transaction"**
4. **Click "Save"**

---

## Step 4: Setup Authentication 🔐

### Configure Auth Settings

1. **Go to Authentication** → **URL Configuration**
2. **Site URL**: Set to `https://localhost:3000` (for development with SSL) or `http://localhost:3000` (without SSL)
3. **Redirect URLs**: Add these URLs:
   ```
   https://localhost:3000/reset-password
   http://localhost:3000/reset-password
   https://your-staging-domain.com/reset-password
   https://your-live-domain.com/reset-password
   ```

> 💡 **Note**: Include both HTTP and HTTPS localhost URLs to support different SSL configurations

### Configure OTP Length

⚠️ **IMPORTANT**: Shelf.nu expects 6-digit OTP codes. Supabase's default has changed to 8 digits, which will cause authentication to fail.

1. **Go to Authentication** → **Sign In / Providers** → **Email**
2. **Scroll down to "OTP Settings"**
3. **Set "OTP Length" to 6 digits**
4. **Click "Save"**

> 💡 **Why this is important**: If the OTP length is not set to 6, users won't be able to sign up or log in, as the application only accepts 6-digit codes.

### Setup Email Templates for OTP

Shelf uses One-Time Passwords (OTP) instead of magic links. Update the email templates:

1. **Go to Authentication** → **Email Templates**
2. **Update each template** with the content below:

<details>
<summary><strong>📧 Confirm Signup Template</strong> (click to expand)</summary>

Replace the entire email content with:

```html
<p>
  To confirm your account, please use the following One Time Password (OTP):
</p>
<h2><b>{{ .Token }}</b></h2>
<p>
  Don't share this OTP with anyone. Our customer service team will never ask you
  for your password, OTP, credit card, or banking info. We hope to see you again
  soon.
</p>
```

</details>

<details>
<summary><strong>🔐 Magic Link Template</strong> (click to expand)</summary>

Replace the entire email content with:

```html
<p>To authenticate, please use the following One Time Password (OTP):</p>
<h2><b>{{ .Token }}</b></h2>
<p>
  Don't share this OTP with anyone. Our customer service team will never ask you
  for your password, OTP, credit card, or banking info. We hope to see you again
  soon.
</p>
```

</details>

<details>
<summary><strong>🔄 Reset Password Template</strong> (click to expand)</summary>

Replace the entire email content with:

```html
<h2>Reset Password</h2>
<p>To reset your password, please use the following (OTP):</p>
<h2><b>{{ .Token }}</b></h2>
<p>
  Don't share this OTP with anyone. Our customer service team will never ask you
  for your password, OTP, credit card, or banking info. We hope to see you again
  soon.
</p>
```

</details>

3. **Click "Save"** for each template after updating

---

## Step 5: Create Storage Buckets 🪣

Shelf needs several storage buckets for file uploads. For each bucket below:

### Profile Pictures

1. **Go to Storage** → **Buckets**
2. **Click "Create bucket"**
3. **Name**: `profile-pictures`
4. **Make it public**: ✅ Checked
5. **Click "Create"**

**Setup Policies:**

1. **Click on the bucket** → **Policies**
2. **Create policy for INSERT, UPDATE, DELETE** with:
   - **Expression**: `(bucket_id = 'profile-pictures'::text) AND (false)`
   - **Target roles**: `authenticated` and `anon`

### Assets

1. **Create bucket**: `assets`
2. **Public**: ❌ Unchecked
3. **Policies**: Same as above but with `(bucket_id = 'assets'::text) AND (false)`

### Kits

1. **Create bucket**: `kits`
2. **Public**: ❌ Unchecked
3. **Policies**: Same as above but with `(bucket_id = 'kits'::text) AND (false)`

### Files

1. **Create bucket**: `files`
2. **Public**: ✅ Checked
3. **Policies**: Same as above but with `(bucket_id = 'files'::text) AND (false)`

> 💡 **Why these policies?** They prevent direct browser access to modify files while allowing our server to manage them securely.

---

## Step 6: Complete Your .env File 📝

Your `.env` at the **monorepo root** should now look like this:

```bash
# Database connections
DATABASE_URL="postgres://postgres.xxxxx:[YOUR-PASSWORD]@xxx.pooler.supabase.com:6543/postgres?pgbouncer=true"
DIRECT_URL="postgres://postgres.xxxxx:[YOUR-PASSWORD]@xxx.supabase.com:5432/postgres"

# Supabase API
SUPABASE_URL="https://your-project-ref.supabase.co"
SUPABASE_ANON_PUBLIC="sb_publishable_..."
SUPABASE_SECRET_KEY="sb_secret_..."

# App configuration
SESSION_SECRET="generate-with-openssl-rand-hex-32"  # openssl rand -hex 32
SERVER_URL="https://localhost:3000"  # With SSL (recommended)
# SERVER_URL="http://localhost:3000"  # Without SSL
FINGERPRINT="a-custom-host-fingerprint"

# Features (optional - set to false to disable premium features)
ENABLE_PREMIUM_FEATURES="false"

# Email configuration (required for auth emails)
SMTP_HOST="smtp.yourhost.com"
SMTP_PORT=465
SMTP_USER="you@example.com"
SMTP_PWD="yourSMTPpassword"
SMTP_FROM="You from Shelf.nu <you@example.com>"

# Map integration (optional)
MAPTILER_TOKEN="your-maptiler-token"
GEOCODING_USER_AGENT="Your App Name (https://yoursite.com)"

# Security
INVITE_TOKEN_SECRET="generate-with-openssl-rand-hex-32"  # openssl rand -hex 32

# Analytics (optional)
MICROSOFT_CLARITY_ID="your-clarity-id"
```

---

## Step 7: Generate Session Secrets 🔐

Generate secure random strings for your secrets:

```bash
# Generate session secret
openssl rand -hex 32

# Generate invite token secret
openssl rand -hex 32

# Generate fingerprint
openssl rand -hex 32
```

Copy these values to your `.env` file.

---

## Step 8: Setup Email (Required) 📧

Shelf requires email configuration for user authentication. You can use:

- **Gmail**: Use app passwords
- **SendGrid**: Free tier available
- **Mailgun**: Free tier available
- **Any SMTP provider**

Update the SMTP settings in your `.env` file with your email provider's details.

---

## Step 9: Optional Integrations 🔌

### Map Integration

Get a free [MapTiler](https://www.maptiler.com/) account for location features:

1. Sign up at MapTiler
2. Get your API key
3. Add to your `.env` file:

```bash
MAPTILER_TOKEN="your_token_here"
```

### Geocoding

Shelf.nu uses [OpenStreetMap Nominatim](https://nominatim.openstreetmap.org/) for geocoding addresses into map coordinates. This is a free service that requires no API key or registration.

**Configuration:**

- Set `GEOCODING_USER_AGENT` environment variable to identify your deployment
- Example: `GEOCODING_USER_AGENT="My Company Assets (https://assets.mycompany.com)"`
- Defaults to "Self-hosted Asset Management System" if not set

**How it works:**

- When you add an address to a location, it's automatically geocoded and cached in the database
- Subsequent page loads use the cached coordinates for instant map display
- Rate limit: 1 request per second (automatically handled)

**Important limitations:**

- Nominatim has [usage policies](https://operations.osmfoundation.org/policies/nominatim/) you should be aware of
- For heavy usage, consider running your own Nominatim instance
- The service runs on donated servers with limited capacity

**For production deployments with high geocoding volume:**

- Consider commercial alternatives like MapBox, Google Maps, or MapTiler geocoding APIs
- Set up your own Nominatim server following the [installation guide](https://nominatim.org/release-docs/latest/admin/Installation/)

---

## Verification ✅

Your Supabase setup is complete! You should now have:

- ✅ Supabase project created
- ✅ Database connection strings in `.env`
- ✅ API keys in `.env`
- ✅ Connection mode set to "Transaction"
- ✅ OTP length set to 6 digits
- ✅ Auth templates configured for OTP
- ✅ Storage buckets created with policies
- ✅ Email configuration completed
- ✅ Session secrets generated

## Next Steps 🚀

Now you can return to the main setup and run:

```bash
pnpm webapp:setup
pnpm webapp:dev
```

**With SSL:** Your Shelf.nu app will be available at `https://localhost:3000` 🔒  
**Without SSL:** Your Shelf.nu app will be available at `http://localhost:3000` 🎉

Your app should connect to Supabase successfully!

---

## Troubleshooting 🔧

### Common Issues

**Connection Error**: Double-check your database password and connection strings  
**Auth Not Working**: Verify email templates use the escaped token syntax instead of URLs  
**File Upload Fails**: Ensure storage buckets exist and have proper policies  
**Email Issues**: Test your SMTP settings with a simple email client first

### Getting Help

- 💬 [Join our Discord](https://discord.gg/8he9W7aTJu)
- 📖 [Browse all documentation](./README.md)
- 🐛 [Report issues on GitHub](https://github.com/Shelf-nu/shelf.nu/issues)

---

## Production Setup 🚀

This guide covers development setup. For production deployment, see our [Deployment Guide](./deployment.md).
