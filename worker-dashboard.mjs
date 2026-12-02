function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

function getToken(request) {
  const authorization = request.headers.get('authorization') || '';
  const bearer = authorization.match(/^Bearer\s+(.+)$/i)?.[1];
  if (bearer) return bearer;

  const cookie = request.headers.get('cookie') || '';
  for (const part of cookie.split(';')) {
    const [name, ...value] = part.trim().split('=');
    if (name !== 'kch_auth') continue;
    try {
      return decodeURIComponent(value.join('='));
    } catch {
      return value.join('=');
    }
  }
  return null;
}

export function createDashboardHandler({ jwt }) {
  return async function handleDashboardRequest(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname !== '/api/dashboard/me') return null;
    if (request.method !== 'GET') return jsonResponse({ message: 'Method not allowed' }, 405);

    const token = getToken(request);
    if (!token) return jsonResponse({ message: 'No token provided' }, 401);
    if (!env.JWT_SECRET) return jsonResponse({ message: 'Authentication is not configured.' }, 503);

    let claims;
    try {
      claims = jwt.verify(token, env.JWT_SECRET);
    } catch {
      return jsonResponse({ message: 'Invalid token' }, 401);
    }
    if (!claims?.id) return jsonResponse({ message: 'Invalid token' }, 401);

    try {
      const { results: userRows = [] } = await env.DB.prepare(
        'SELECT id, name, email, role, created_at FROM users WHERE id = ? LIMIT 1'
      ).bind(claims.id).all();
      const user = userRows[0];
      if (!user) return jsonResponse({ message: 'Account not found' }, 404);

      const normalizedEmail = String(user.email || '').trim().toLowerCase();
      const [donationResult, donationSummaryResult] = await Promise.all([
        env.DB.prepare(`
        SELECT id, amount, currency, method, status, donation_type, donation_date
        FROM donations
        WHERE LOWER(TRIM(COALESCE(donor_email, ''))) = ?
        ORDER BY donation_date DESC, id DESC
        LIMIT 100
        `).bind(normalizedEmail).all(),
        env.DB.prepare(`
          SELECT COALESCE(currency, 'UGX') AS currency, COUNT(*) AS donation_count,
            SUM(CASE WHEN status = 'Received' THEN 1 ELSE 0 END) AS received_count,
            SUM(CASE WHEN status = 'Received' THEN amount ELSE 0 END) AS received_total
          FROM donations
          WHERE LOWER(TRIM(COALESCE(donor_email, ''))) = ?
          GROUP BY COALESCE(currency, 'UGX')
        `).bind(normalizedEmail).all()
      ]);
      const donations = donationResult.results || [];
      const donationSummaries = donationSummaryResult.results || [];

      const { results: sponsorships = [] } = await env.DB.prepare(`
        SELECT s.id, s.child_id, s.start_date, s.end_date, s.status, s.monthly_amount,
          c.name AS child_name, c.age AS child_age
        FROM sponsorships s
        LEFT JOIN children c ON c.id = s.child_id
        WHERE s.sponsor_id = ?
        ORDER BY s.created_at DESC, s.id DESC
      `).bind(user.id).all();

      let volunteer = null;
      if (user.role === 'volunteer') {
        const { results: volunteerRows = [] } = await env.DB.prepare(`
          SELECT hours_contributed, status, last_visit_date
          FROM volunteers
          WHERE LOWER(TRIM(COALESCE(email, ''))) = ?
          ORDER BY id DESC
          LIMIT 1
        `).bind(normalizedEmail).all();
        volunteer = volunteerRows[0] || null;
      }

      const activeSponsorships = sponsorships.filter(sponsorship => sponsorship.status === 'Active');
      return jsonResponse({
        profile: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          createdAt: user.created_at
        },
        summary: {
          donations: donationSummaries.reduce((total, row) => total + Number(row.donation_count || 0), 0),
          receivedDonations: donationSummaries.reduce((total, row) => total + Number(row.received_count || 0), 0),
          receivedByCurrency: donationSummaries
            .filter(row => Number(row.received_total || 0) > 0)
            .map(row => ({
              currency: String(row.currency || 'UGX').toUpperCase(),
              amount: Number(row.received_total)
            })),
          activeSponsorships: activeSponsorships.length,
          monthlySponsorshipAmount: activeSponsorships.reduce(
            (total, sponsorship) => total + Number(sponsorship.monthly_amount || 0),
            0
          )
        },
        donations,
        sponsorships,
        volunteer
      });
    } catch (error) {
      console.error('Account dashboard query failed:', error);
      return jsonResponse({ message: 'Unable to load account data right now.' }, 500);
    }
  };
}
