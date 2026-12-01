const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const pool = require('../config/database');
const { getRuntimeValue } = require('../config/runtime-env');
const { verifyToken } = require('../middleware/auth');

const CURRENT_TERMS_VERSION = '2026-12-01';
const CURRENT_PRIVACY_VERSION = '2026-12-01';
const CURRENT_COOKIE_VERSION = '2026-12-01';
const AUTH_COOKIE_NAME = 'kch_auth';
const AUTH_COOKIE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const AUTH_COOKIE_REMEMBER_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const CONSENT_COOKIE_NAME = 'kch_cookie_consent';
const CONSENT_COOKIE_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;

function isSecureRequest(req) {
  if (req.secure) return true;
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return forwardedProto === 'https';
}

function setAuthCookie(res, req, token, { rememberMe } = {}) {
  const options = {
    httpOnly: true,
    sameSite: 'lax',
    secure: isSecureRequest(req),
    path: '/'
  };

  if (rememberMe === true) {
    options.maxAge = AUTH_COOKIE_REMEMBER_MAX_AGE_MS;
  } else if (rememberMe === undefined) {
    options.maxAge = AUTH_COOKIE_MAX_AGE_MS;
  }
  // When rememberMe === false, omit maxAge so the cookie acts as a browser session cookie

  res.cookie(AUTH_COOKIE_NAME, token, options);
}

function clearAuthCookie(res, req) {
  res.clearCookie(AUTH_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isSecureRequest(req),
    path: '/'
  });
}

async function recordLegalConsent(conn, { userId, email, termsVersion, privacyVersion, req }) {
  const ipAddress = String(
    req.headers['cf-connecting-ip'] ||
    req.headers['x-forwarded-for'] ||
    req.ip ||
    ''
  ).split(',')[0].trim().slice(0, 64) || null;
  const userAgent = String(req.headers['user-agent'] || '').slice(0, 255) || null;

  try {
    await conn.query(
      'INSERT INTO legal_consents (user_id, email, terms_version, privacy_version, ip_address, user_agent, accepted_at) VALUES (?, ?, ?, ?, ?, ?, NOW())',
      [userId, email, termsVersion, privacyVersion, ipAddress, userAgent]
    );
  } catch (error) {
    // Keep signup compatible if an existing database has not yet applied the legal_consents table migration
    console.warn('Could not persist legal_consents record:', error.message);
  }
}

// Login
router.post('/login', async (req, res) => {
  try {
    const { email, password, rememberMe } = req.body;

    if (!email || !password) {
      return res.status(400).json({ message: 'Email and password required' });
    }

    const conn = await pool.getConnection();
    const [users] = await conn.query('SELECT * FROM users WHERE email = ?', [String(email).trim()]);
    conn.release();

    if (users.length === 0) {
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    const user = users[0];
    const passwordMatch = await bcrypt.compare(password, user.password_hash);

    if (!passwordMatch) {
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    const jwtSecret = getRuntimeValue('JWT_SECRET');
    if (!jwtSecret) {
      return res.status(503).json({ message: 'Authentication is not configured.' });
    }

    const tokenExpiresIn = rememberMe === true ? '30d' : getRuntimeValue('JWT_EXPIRE', '7d');
    const token = jwt.sign(
      { id: user.id, email: user.email, role: user.role, name: user.name },
      jwtSecret,
      { expiresIn: tokenExpiresIn }
    );

    setAuthCookie(res, req, token, { rememberMe });

    res.json({
      message: 'Login successful',
      token,
      user: { id: user.id, email: user.email, role: user.role, name: user.name }
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// Register (admin only)
router.post('/register', verifyToken, async (req, res) => {
  try {
    const { email, password, name, role, phone } = req.body;

    // Check if user is admin
    if (req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Only admins can create users' });
    }

    if (!email || !password || !name) {
      return res.status(400).json({ message: 'Email, password, and name required' });
    }

    const passwordHash = await bcrypt.hash(password, 10);

    const jwtSecret = getRuntimeValue('JWT_SECRET');
    if (!jwtSecret) {
      return res.status(503).json({ message: 'Authentication is not configured.' });
    }

    const conn = await pool.getConnection();
    await conn.query(
      'INSERT INTO users (email, password_hash, name, role, phone) VALUES (?, ?, ?, ?, ?)',
      [email, passwordHash, name, role || 'staff', phone || null]
    );
    conn.release();

    res.status(201).json({ message: 'User created successfully' });
  } catch (error) {
    console.error('Register error:', error);
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(400).json({ message: 'Email already exists' });
    }
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

// PUBLIC SIGNUP - Anyone can create an account
router.post('/signup', async (req, res) => {
  try {
    const {
      email,
      password,
      name,
      firstName,
      lastName,
      joinAs,
      acceptedTerms,
      termsVersion,
      privacyVersion
    } = req.body;

    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    // Use firstName + lastName if provided, otherwise use name
    const fullName = (name || `${firstName || ''} ${lastName || ''}`).trim();

    if (!normalizedEmail || !password || !fullName) {
      return res.status(400).json({ message: 'Email, password, and name required' });
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      return res.status(400).json({ message: 'Please enter a valid email address.' });
    }

    if (password.length < 8) {
      return res.status(400).json({ message: 'Password must be at least 8 characters' });
    }

    if (acceptedTerms !== true) {
      return res.status(400).json({
        message: 'You must agree to the Terms of Service and Privacy Policy to create an account.'
      });
    }

    if (termsVersion !== CURRENT_TERMS_VERSION || privacyVersion !== CURRENT_PRIVACY_VERSION) {
      return res.status(409).json({
        message: 'The legal documents have changed. Please review the current versions and try again.'
      });
    }

    const userRole = joinAs || 'donor';
    if (!['donor', 'volunteer'].includes(userRole)) {
      return res.status(400).json({ message: 'Choose a supported account type.' });
    }
    const passwordHash = await bcrypt.hash(password, 10);

    const jwtSecret = getRuntimeValue('JWT_SECRET');
    if (!jwtSecret) {
      return res.status(503).json({ message: 'Authentication is not configured.' });
    }

    const resolvedTermsVersion = CURRENT_TERMS_VERSION;
    const resolvedPrivacyVersion = CURRENT_PRIVACY_VERSION;
    const acceptedAt = new Date().toISOString();

    const conn = await pool.getConnection();
    
    try {
      const [result] = await conn.query(
        'INSERT INTO users (email, password_hash, name, role, status, created_at) VALUES (?, ?, ?, ?, ?, NOW())',
        [normalizedEmail, passwordHash, fullName, userRole, 'active']
      );

      await recordLegalConsent(conn, {
        userId: result.insertId,
        email: normalizedEmail,
        termsVersion: resolvedTermsVersion,
        privacyVersion: resolvedPrivacyVersion,
        req
      });
      
      conn.release();

      // Create JWT token for auto-login
      const token = jwt.sign(
        { id: result.insertId, email: normalizedEmail, role: userRole, name: fullName },
        jwtSecret,
        { expiresIn: getRuntimeValue('JWT_EXPIRE', '7d') }
      );

      setAuthCookie(res, req, token);

      res.status(201).json({
        message: 'Account created successfully',
        token,
        user: { id: result.insertId, email: normalizedEmail, role: userRole, name: fullName },
        termsAccepted: true,
        termsVersion: resolvedTermsVersion,
        privacyVersion: resolvedPrivacyVersion,
        acceptedAt
      });
    } catch (dbError) {
      conn.release();
      if (dbError.code === 'ER_DUP_ENTRY') {
        return res.status(400).json({ message: 'Email already exists' });
      }
      throw dbError;
    }
  } catch (error) {
    console.error('Signup error:', error);
    res.status(500).json({ message: 'Server error', error: error.message });
  }
});

router.post('/bootstrap', async (req, res) => {
  const setupToken = getRuntimeValue('KCH_ADMIN_SETUP_TOKEN');
  if (!setupToken) {
    return res.status(404).json({ message: 'Route not found' });
  }

  const submittedToken = String(req.body.setupToken || '');
  const expectedBuffer = Buffer.from(setupToken);
  const submittedBuffer = Buffer.from(submittedToken);
  if (expectedBuffer.length !== submittedBuffer.length ||
      !crypto.timingSafeEqual(expectedBuffer, submittedBuffer)) {
    return res.status(401).json({ message: 'Invalid setup token' });
  }

  const { email, name, password } = req.body;
  if (typeof email !== 'string' || typeof name !== 'string' ||
      typeof password !== 'string' || !email.trim() || !name.trim() || password.length < 12) {
    return res.status(400).json({ message: 'Email, name, and a password of at least 12 characters are required.' });
  }

  let conn;
  try {
    conn = await pool.getConnection();
    const [admins] = await conn.query("SELECT id FROM users WHERE role = 'admin' LIMIT 1");
    if (admins.length) {
      return res.status(409).json({ message: 'An administrator account already exists.' });
    }

    const passwordHash = await bcrypt.hash(password, 12);
    await conn.query(
      'INSERT INTO users (email, password_hash, name, role, status) VALUES (?, ?, ?, ?, ?)',
      [email.trim(), passwordHash, name.trim(), 'admin', 'active']
    );
    return res.status(201).json({ message: 'Administrator account created. You can now sign in.' });
  } catch (error) {
    console.error('Admin bootstrap error:', error);
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ message: 'An account already uses this email.' });
    }
    return res.status(500).json({ message: 'Could not create the administrator account.' });
  } finally {
    if (conn) conn.release();
  }
});

// Current legal document versions & cookie consent endpoints
router.get('/legal', (req, res) => {
  res.json({
    termsVersion: CURRENT_TERMS_VERSION,
    privacyVersion: CURRENT_PRIVACY_VERSION,
    cookiePolicyVersion: CURRENT_COOKIE_VERSION
  });
});

router.post('/cookie-consent', (req, res) => {
  const { functional = false, analytics = false } = req.body || {};
  const consent = {
    necessary: true,
    functional: functional === true,
    analytics: analytics === true,
    version: CURRENT_COOKIE_VERSION,
    updatedAt: new Date().toISOString()
  };

  res.cookie(CONSENT_COOKIE_NAME, JSON.stringify(consent), {
    httpOnly: false,
    sameSite: 'lax',
    secure: isSecureRequest(req),
    path: '/',
    maxAge: CONSENT_COOKIE_MAX_AGE_MS
  });

  res.json({ saved: true, consent });
});

// Get current user
router.get('/me', verifyToken, (req, res) => {
  res.json({ user: req.user });
});

// Logout (clear HttpOnly auth cookie + frontend clears local state)
router.post('/logout', (req, res) => {
  clearAuthCookie(res, req);
  res.json({ message: 'Logged out successfully' });
});

module.exports = router;
