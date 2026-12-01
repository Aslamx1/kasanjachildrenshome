const jwt = require('jsonwebtoken');
const { getRuntimeValue } = require('../config/runtime-env');

const parseCookies = (cookieHeader = '') => {
  const cookies = {};
  for (const part of String(cookieHeader).split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex === -1) continue;
    const key = part.slice(0, eqIndex).trim();
    const value = part.slice(eqIndex + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(value);
    } catch {
      cookies[key] = value;
    }
  }
  return cookies;
};

// Verify JWT Token (from Authorization Bearer header or HttpOnly kch_auth cookie)
const verifyToken = (req, res, next) => {
  const bearerToken = req.headers.authorization?.split(' ')[1];
  const cookieToken = parseCookies(req.headers.cookie).kch_auth;
  const token = bearerToken || cookieToken;

  if (!token) {
    return res.status(401).json({ message: 'No token provided' });
  }

  const jwtSecret = getRuntimeValue('JWT_SECRET');
  if (!jwtSecret) {
    return res.status(503).json({ message: 'Authentication is not configured.' });
  }

  try {
    const decoded = jwt.verify(token, jwtSecret);
    req.user = decoded;
    next();
  } catch (error) {
    return res.status(401).json({ message: 'Invalid token', error: error.message });
  }
};

// Check user role
const checkRole = (allowedRoles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ message: 'Not authenticated' });
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({ message: 'Insufficient permissions' });
    }

    next();
  };
};

module.exports = { verifyToken, checkRole };
