const test = require('node:test');
const assert = require('node:assert/strict');

async function loadDashboardHandler() {
  const { createDashboardHandler } = await import('../worker-dashboard.mjs');
  return createDashboardHandler({
    jwt: {
      verify(token) {
        if (token !== 'valid-token') throw new Error('Invalid token');
        return { id: 12 };
      }
    }
  });
}

function createDatabase(data) {
  const queries = [];
  return {
    queries,
    prepare(sql) {
      return {
        bind(...values) {
          queries.push({ sql, values });
          return {
            async all() {
              if (sql.includes('FROM users')) return { results: [data.user] };
              if (sql.includes('GROUP BY COALESCE(currency')) {
                return { results: data.donationSummaries || [] };
              }
              if (sql.includes('FROM donations')) return { results: data.donations || [] };
              if (sql.includes('FROM sponsorships')) return { results: data.sponsorships || [] };
              if (sql.includes('FROM volunteers')) return { results: data.volunteers || [] };
              throw new Error('Unexpected dashboard query');
            }
          };
        }
      };
    }
  };
}

test('account dashboard requires a valid bearer token', async () => {
  const handle = await loadDashboardHandler();
  const response = await handle(new Request('https://example.test/api/dashboard/me'), {
    JWT_SECRET: 'test-secret'
  });

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { message: 'No token provided' });
});

test('account dashboard returns only the signed-in user records and real summaries', async () => {
  const database = createDatabase({
    user: { id: 12, name: 'Supporter', email: 'SUPPORTER@example.com', role: 'donor', created_at: '2026-01-03' },
    donations: [
      { id: 4, amount: 125000, currency: 'UGX', method: 'mobile_money', status: 'Received', donation_date: '2026-11-20' },
      { id: 3, amount: 50000, currency: 'UGX', method: 'bank_transfer', status: 'Pending', donation_date: '2026-11-10' }
    ],
    donationSummaries: [
      { currency: 'UGX', donation_count: 2, received_count: 1, received_total: 125000 }
    ],
    sponsorships: [
      { id: 8, child_id: 2, child_name: 'Child A', child_age: 10, child_status: 'Active', status: 'Active', monthly_amount: 75000 }
    ]
  });
  const handle = await loadDashboardHandler(database);
  const response = await handle(new Request('https://example.test/api/dashboard/me', {
    headers: { Authorization: 'Bearer valid-token' }
  }), { DB: database, JWT_SECRET: 'test-secret' });

  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.profile.id, 12);
  assert.equal(result.summary.donations, 2);
  assert.equal(result.summary.receivedDonations, 1);
  assert.deepEqual(result.summary.receivedByCurrency, [{ currency: 'UGX', amount: 125000 }]);
  assert.equal(result.summary.activeSponsorships, 1);
  assert.equal(result.summary.monthlySponsorshipAmount, 75000);
  assert.equal(result.donations[0].id, 4);
  assert.equal(result.sponsorships[0].child_name, 'Child A');
  assert.equal(Object.prototype.hasOwnProperty.call(result.sponsorships[0], 'medical_info'), false);

  const donationQuery = database.queries.find(query => query.sql.includes('FROM donations'));
  const sponsorshipQuery = database.queries.find(query => query.sql.includes('FROM sponsorships'));
  assert.deepEqual(donationQuery.values, ['supporter@example.com']);
  assert.deepEqual(sponsorshipQuery.values, [12]);
});

test('account dashboard returns live volunteer hours only when a volunteer record is linked', async () => {
  const database = createDatabase({
    user: { id: 12, name: 'Volunteer', email: 'volunteer@example.com', role: 'volunteer', created_at: '2026-01-03' },
    volunteers: [{ hours_contributed: 18, status: 'Active', last_visit_date: '2026-11-30' }]
  });
  const handle = await loadDashboardHandler(database);
  const response = await handle(new Request('https://example.test/api/dashboard/me', {
    headers: { Authorization: 'Bearer valid-token' }
  }), { DB: database, JWT_SECRET: 'test-secret' });

  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.volunteer, {
    hours_contributed: 18,
    status: 'Active',
    last_visit_date: '2026-11-30'
  });
});
