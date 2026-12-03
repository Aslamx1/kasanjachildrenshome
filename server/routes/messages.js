const express = require('express');
const pool = require('../config/database');
const { verifyToken } = require('../middleware/auth');

const router = express.Router();
const permittedRoles = new Set(['admin', 'staff', 'manager', 'coordinator', 'donor', 'volunteer']);

router.use(verifyToken, (req, res, next) => {
  if (!permittedRoles.has(req.user.role)) {
    return res.status(403).json({ message: 'Messaging is not available for this account.' });
  }
  next();
});

router.get('/', async (req, res) => {
  let connection;
  try {
    connection = await pool.getConnection();
    const [threads] = await connection.query(`
      SELECT
        t.id, t.subject, t.status, t.created_at, t.updated_at,
        u.id AS participant_id, u.name AS participant_name, u.role AS participant_role,
        (SELECT m.body FROM messages m WHERE m.thread_id = t.id ORDER BY m.id DESC LIMIT 1) AS last_message,
        (SELECT m.created_at FROM messages m WHERE m.thread_id = t.id ORDER BY m.id DESC LIMIT 1) AS last_message_at,
        (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id AND m.sender_id <> ? AND m.read_at IS NULL) AS unread_count
      FROM message_threads t
      JOIN users u ON u.id = t.owner_user_id
      WHERE (? = 1 OR t.owner_user_id = ?)
      ORDER BY t.updated_at DESC, t.id DESC
    `, [req.user.id, req.user.role === 'admin' ? 1 : 0, req.user.id]);
    res.json(threads);
  } catch (error) {
    console.error('Loading message threads failed:', error);
    res.status(500).json({ message: 'Could not load messages.' });
  } finally {
    if (connection) connection.release();
  }
});

router.post('/', async (req, res) => {
  if (req.user.role === 'admin') {
    return res.status(403).json({ message: 'Select a supporter conversation to reply.' });
  }

  const subject = typeof req.body?.subject === 'string' ? req.body.subject.trim() : '';
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (!subject || subject.length > 120 || !body || body.length > 5000) {
    return res.status(400).json({ message: 'Enter a subject (up to 120 characters) and a message (up to 5,000 characters).' });
  }

  let connection;
  let threadId;
  try {
    connection = await pool.getConnection();
    const [result] = await connection.query(
      'INSERT INTO message_threads (owner_user_id, subject, status) VALUES (?, ?, ?)',
      [req.user.id, subject, 'open']
    );
    threadId = result.insertId;
    if (!threadId) throw new Error('The message thread was not created.');

    await connection.query(
      'INSERT INTO messages (thread_id, sender_id, body) VALUES (?, ?, ?)',
      [threadId, req.user.id, body]
    );
    res.status(201).json({ id: threadId, message: 'Message sent to KCH.' });
  } catch (error) {
    if (connection && threadId) {
      try {
        await connection.query('DELETE FROM message_threads WHERE id = ?', [threadId]);
      } catch (cleanupError) {
        console.error('Cleaning up an incomplete message thread failed:', cleanupError);
      }
    }
    console.error('Creating message thread failed:', error);
    res.status(500).json({ message: 'Could not send your message. Please try again.' });
  } finally {
    if (connection) connection.release();
  }
});

router.get('/:threadId', async (req, res) => {
  let connection;
  try {
    connection = await pool.getConnection();
    const [threads] = await connection.query(`
      SELECT t.id, t.owner_user_id, t.subject, t.status, t.created_at, t.updated_at,
        u.name AS participant_name, u.role AS participant_role
      FROM message_threads t
      JOIN users u ON u.id = t.owner_user_id
      WHERE t.id = ? AND (? = 1 OR t.owner_user_id = ?)
    `, [req.params.threadId, req.user.role === 'admin' ? 1 : 0, req.user.id]);
    const thread = threads[0];
    if (!thread) return res.status(404).json({ message: 'Message thread not found.' });

    await connection.query(
      'UPDATE messages SET read_at = CURRENT_TIMESTAMP WHERE thread_id = ? AND sender_id <> ? AND read_at IS NULL',
      [thread.id, req.user.id]
    );
    const [messages] = await connection.query(`
      SELECT m.id, m.sender_id, m.body, m.created_at, m.read_at, u.name AS sender_name, u.role AS sender_role
      FROM messages m
      JOIN users u ON u.id = m.sender_id
      WHERE m.thread_id = ?
      ORDER BY m.id ASC
    `, [thread.id]);
    res.json({ thread, messages });
  } catch (error) {
    console.error('Loading message thread failed:', error);
    res.status(500).json({ message: 'Could not load this conversation.' });
  } finally {
    if (connection) connection.release();
  }
});

router.post('/:threadId/replies', async (req, res) => {
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (!body || body.length > 5000) {
    return res.status(400).json({ message: 'Enter a message of up to 5,000 characters.' });
  }

  let connection;
  try {
    connection = await pool.getConnection();
    const [threads] = await connection.query(
      'SELECT id, owner_user_id FROM message_threads WHERE id = ? AND (? = 1 OR owner_user_id = ?)',
      [req.params.threadId, req.user.role === 'admin' ? 1 : 0, req.user.id]
    );
    const thread = threads[0];
    if (!thread) return res.status(404).json({ message: 'Message thread not found.' });

    await connection.query(
      'INSERT INTO messages (thread_id, sender_id, body) VALUES (?, ?, ?)',
      [thread.id, req.user.id, body]
    );
    await connection.query(
      "UPDATE message_threads SET status = 'open', updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      [thread.id]
    );
    res.status(201).json({ message: 'Reply sent.' });
  } catch (error) {
    console.error('Sending message reply failed:', error);
    res.status(500).json({ message: 'Could not send your reply. Please try again.' });
  } finally {
    if (connection) connection.release();
  }
});

router.patch('/:threadId', async (req, res) => {
  if (req.user.role !== 'admin') {
    return res.status(403).json({ message: 'Only administrators can update conversation status.' });
  }
  const status = req.body?.status;
  if (!['open', 'closed'].includes(status)) {
    return res.status(400).json({ message: 'Conversation status must be open or closed.' });
  }

  let connection;
  try {
    connection = await pool.getConnection();
    const [result] = await connection.query(
      'UPDATE message_threads SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      [status, req.params.threadId]
    );
    if (!result.affectedRows) return res.status(404).json({ message: 'Message thread not found.' });
    res.json({ message: `Conversation marked ${status}.` });
  } catch (error) {
    console.error('Updating message thread failed:', error);
    res.status(500).json({ message: 'Could not update conversation status.' });
  } finally {
    if (connection) connection.release();
  }
});

module.exports = router;
