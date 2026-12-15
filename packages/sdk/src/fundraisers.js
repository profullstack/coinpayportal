/**
 * Fundraisers: GoFundMe-style campaigns. Donors give in any coin the
 * organizer's business receives, or PayPal; funds settle to that business.
 *
 * New campaigns start in review (status `pending_review`) and go public only
 * when a CoinPay admin approves them; editing a live campaign's story, title,
 * summary, beneficiary, category or image sends it back to review.
 *
 * Reads (list, get, donate) are public. Creating, editing, posting updates and
 * reading donor emails need a session token or that business's API key.
 */

const q = (params) => {
  const entries = Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '');
  return entries.length ? '?' + new URLSearchParams(entries.map(([k, v]) => [k, String(v)])).toString() : '';
};
const json = (method, body) => ({ method, body: JSON.stringify(body) });
const path = (slug, rest = '') => '/fundraisers/' + encodeURIComponent(slug) + rest;

/** Active public campaigns, or your own with { mine: true }. */
export async function listFundraisers(client, { mine, category, q: search, limit, offset } = {}) {
  const data = await client.request('/fundraisers' + q({ mine: mine ? '1' : undefined, category, q: search, limit, offset }));
  return data.fundraisers ?? [];
}

/** One campaign with its recent donations and updates. */
export async function getFundraiser(client, slug) {
  return client.request(path(slug));
}

/**
 * Create a campaign. goalUsd and title are required; businessId is required
 * with a session token (an API key is already locked to its business).
 */
export async function createFundraiser(client, { businessId, title, goalUsd, story, summary, beneficiary, category, imageUrl, endsAt, slug }) {
  const data = await client.request(
    '/fundraisers',
    json('POST', {
      business_id: businessId,
      title,
      goal_usd: goalUsd,
      story,
      summary,
      beneficiary,
      category,
      image_url: imageUrl,
      ends_at: endsAt,
      slug,
    })
  );
  return data.fundraiser;
}

/**
 * Edit fields or set status. After approval: 'active' | 'paused' | 'closed'.
 * A rejected campaign is resubmitted with 'pending_review'; one in review is withdrawn with 'closed'.
 */
export async function updateFundraiser(client, slug, { title, goalUsd, story, summary, beneficiary, category, imageUrl, endsAt, status } = {}) {
  const body = {};
  if (title !== undefined) body.title = title;
  if (goalUsd !== undefined) body.goal_usd = goalUsd;
  if (story !== undefined) body.story = story;
  if (summary !== undefined) body.summary = summary;
  if (beneficiary !== undefined) body.beneficiary = beneficiary;
  if (category !== undefined) body.category = category;
  if (imageUrl !== undefined) body.image_url = imageUrl;
  if (endsAt !== undefined) body.ends_at = endsAt;
  if (status !== undefined) body.status = status;
  const data = await client.request(path(slug), json('PATCH', body));
  return data.fundraiser;
}

/** Post an update donors see on the campaign page. */
export async function postFundraiserUpdate(client, slug, text) {
  const data = await client.request(path(slug, '/updates'), json('POST', { body: text }));
  return data.update;
}

/** Every donation with donor emails (organizer only). status: 'paid' | 'pending'. */
export async function listFundraiserDonations(client, slug, { status } = {}) {
  const data = await client.request(path(slug, '/donations') + q({ status }));
  return data.donations ?? [];
}

/** Start a donation; returns { checkout_url, session_id, expires_at }. No auth needed. */
export async function donateToFundraiser(client, slug, { amount, email, name, message, anonymous } = {}) {
  return client.request(
    path(slug, '/donate'),
    json('POST', { amount, donor_email: email, donor_name: name, message, is_anonymous: !!anonymous })
  );
}
