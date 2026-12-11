/*
 * The page Whop sends a buyer back to after checkout.
 *
 * Whop adds `status` and a payment id to the address:
 *   status=success  and payment_id=pay_...   (hosted checkout link)
 *   status=succeeded and payment=pay_...     (embedded checkout return)
 * A failed or canceled payment arrives with status=failed or status=canceled.
 *
 * The page does not unlock anything itself. It sends the payment id to
 * /api/unlock. The Worker asks Whop if the payment is paid and the membership
 * is active, then sets an HttpOnly cookie. Only that cookie opens the board.
 */

const USER_KEY = 'rw-user';

const card = document.querySelector('#success-card');

const ARROW =
  '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2.5 8h10M8.5 3.5 13 8l-4.5 4.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" /></svg>';

const CHECK =
  '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m6.5 12.5 3.6 3.6 7.4-8" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /></svg>';

const CARD_ICON =
  '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="3.5" y="5.5" width="17" height="15" rx="3.2" stroke="currentColor" stroke-width="1.7" /><path d="M3.5 10h17" stroke="currentColor" stroke-width="1.7" /><path d="M8 3v4M16 3v4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" /></svg>';

const params = new URLSearchParams(location.search);
const status = (params.get('status') ?? '').toLowerCase();
const paymentId = params.get('payment_id') ?? params.get('payment') ?? '';

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char];
  });
}

function readUser() {
  try {
    const user = JSON.parse(localStorage.getItem(USER_KEY) ?? 'null');
    return user && typeof user.name === 'string' ? user : null;
  } catch {
    return null;
  }
}

function shortId(id) {
  return id.length > 18 ? `${id.slice(0, 14)}…` : id;
}

async function checkPayment(id) {
  try {
    const response = await fetch('/api/unlock', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ paymentId: id }),
    });
    const data = await response.json().catch(() => ({}));
    return { ok: response.ok && data.active === true, data };
  } catch {
    return { ok: false, data: {} };
  }
}

async function checkSession() {
  try {
    const response = await fetch('/api/session', { headers: { accept: 'application/json' } });
    const data = response.ok ? await response.json() : {};
    return { ok: data.active === true, data };
  } catch {
    return { ok: false, data: {} };
  }
}

function showChecking() {
  card.innerHTML = `
    <span class="gate-icon" aria-hidden="true">${CARD_ICON}</span>
    <p class="gate-kicker">Payment received</p>
    <h1 class="gate-title">Confirming your weekly pass</h1>
    <p class="gate-copy">This takes a few seconds. Do not close this page.</p>`;
}

function showPaid(email) {
  const user = readUser();
  const who = user?.name ? escapeHtml(user.name.split(/\s+/)[0]) : '';

  card.innerHTML = `
    <span class="gate-icon is-ok" aria-hidden="true">${CHECK}</span>
    <p class="gate-kicker">Payment successful</p>
    <h1 class="gate-title">${who ? `${who}, you are in` : 'You are in'}</h1>
    <p class="gate-copy">Your weekly access is on. The board is ready for you.</p>
    <div class="gate-price">
      <span class="gate-amount">$2.99</span>
      <span class="gate-period">per week</span>
    </div>
    ${
      paymentId
        ? `<p class="gate-receipt"><span>Payment</span><span>${escapeHtml(shortId(paymentId))}</span></p>`
        : ''
    }
    <ul class="gate-next">
      <li><span class="gate-next-mark">1</span><span>See every worldwide role on the board.</span></li>
      <li><span class="gate-next-mark">2</span><span>Save the roles you like and mark the ones you applied to.</span></li>
      <li><span class="gate-next-mark">3</span><span>New roles appear as the boards are read.</span></li>
    </ul>
    <a class="gate-cta gate-cta-buy" id="success-go" href="/dashboard">Open the board ${ARROW}</a>
    <p class="gate-fine">Billed every week through Whop until you cancel. A receipt is in your email. Cancel anytime in your Whop account.</p>
    <p class="gate-note" id="success-note">${
      email ? `Signed in as ${escapeHtml(email)}.` : 'Signed in with your Google account.'
    }</p>`;

  if (!user) {
    const go = card.querySelector('#success-go');
    go.textContent = 'Sign in and open the board';
  }
}

function showUnconfirmed(message) {
  card.innerHTML = `
    <span class="gate-icon" aria-hidden="true">${CARD_ICON}</span>
    <p class="gate-kicker">Payment received</p>
    <h1 class="gate-title">We could not confirm it yet</h1>
    <p class="gate-copy">${escapeHtml(message)} Your card may not be charged if Whop shows no payment.</p>
    <a class="gate-cta" href="/dashboard">Open the board ${ARROW}</a>
    <p class="gate-fine">If the card was charged, keep this address and open it again in a minute. The pass turns on as soon as Whop confirms.</p>`;
}

function showFailed() {
  card.innerHTML = `
    <span class="gate-plan-icon" aria-hidden="true">${CARD_ICON}</span>
    <p class="gate-kicker">Payment not complete</p>
    <h1 class="gate-title">The payment did not go through</h1>
    <p class="gate-copy">Nothing was charged for this try. You can start the weekly pass again.</p>
    <a class="gate-cta gate-cta-buy" href="/dashboard">Try again ${ARROW}</a>
    <p class="gate-fine">If your card was charged, the payment shows in your Whop account and in your email.</p>`;
}

function showUnknown() {
  card.innerHTML = `
    <span class="gate-icon" aria-hidden="true">${CARD_ICON}</span>
    <p class="gate-kicker">Weekly access</p>
    <h1 class="gate-title">Check your payment</h1>
    <p class="gate-copy">We did not get a payment status with this visit. If you paid, open the board and sign in with the email you used at Whop.</p>
    <a class="gate-cta" href="/dashboard">Open the board ${ARROW}</a>
    <p class="gate-fine">Paid but still locked? Send your Whop receipt to the address in the footer and we will open access.</p>`;
}

async function start() {
  if (status === 'failed' || status === 'canceled' || status === 'error') {
    showFailed();
    return;
  }

  if (status !== 'success' && status !== 'succeeded') {
    // A returning buyer may already have the cookie.
    const current = await checkSession();
    if (current.ok) showPaid(current.data.email ?? '');
    else showUnknown();
    return;
  }

  if (!paymentId) {
    const current = await checkSession();
    if (current.ok) showPaid(current.data.email ?? '');
    else showUnconfirmed('The address did not include a payment id.');
    return;
  }

  showChecking();
  const result = await checkPayment(paymentId);
  if (result.ok) {
    showPaid(result.data.email ?? '');
    return;
  }
  showUnconfirmed(result.data.error ?? 'Whop did not answer.');
}

start();
