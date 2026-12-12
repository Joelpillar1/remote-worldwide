/* Google sign-in for the landing page. One small modal, no other account. */

const AUTH_KEY = 'rw-user';
const CONFIG_PATH = '/auth.json';

let modal = null;
let modalCard = null;
let lastFocus = null;
let clientId = null;
let clientIdPromise = null;
let googlePromise = null;
let signedIn = readUser();

function readUser() {
  try {
    const value = JSON.parse(localStorage.getItem(AUTH_KEY) ?? 'null');
    return value && typeof value.name === 'string' ? value : null;
  } catch {
    return null;
  }
}

function saveUser(user) {
  signedIn = user;
  try {
    if (user) localStorage.setItem(AUTH_KEY, JSON.stringify(user));
    else localStorage.removeItem(AUTH_KEY);
  } catch {
    // A private window may refuse storage. The session still works on this page.
  }
}

/** Reads the ID token payload. The token comes straight from Google's button. */
function decodeCredential(token) {
  try {
    const part = token.split('.')[1];
    const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const bytes = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
    const json = decodeURIComponent(
      Array.from(bytes, (char) => `%${char.charCodeAt(0).toString(16).padStart(2, '0')}`).join(''),
    );
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function getConfig() {
  if (!clientIdPromise) {
    clientIdPromise = fetch(CONFIG_PATH)
      .then((response) => (response.ok ? response.json() : {}))
      .then((data) => {
        clientId = typeof data.googleClientId === 'string' ? data.googleClientId.trim() : '';
        return clientId;
      })
      .catch(() => {
        clientId = '';
        return '';
      });
  }
  return clientIdPromise;
}

function loadGoogleScript() {
  if (window.google?.accounts?.id) return Promise.resolve();
  if (!googlePromise) {
    googlePromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.defer = true;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error('google script failed'));
      document.head.append(script);
    }).catch((error) => {
      googlePromise = null;
      throw error;
    });
  }
  return googlePromise;
}

/**
 * Asks the Worker to check the account. The owner email gets the access
 * cookie here, so the board opens without the paywall. Everyone else just
 * gets `{ owner: false }` and keeps the normal path.
 */
async function askOwnerAccess(credential) {
  if (!credential) return;
  try {
    const response = await fetch('/api/owner/signin', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ credential }),
    });
    if (!response.ok) return;
    await response.json();
  } catch {
    // The normal gate and paywall still work.
  }
}

async function onCredential(response) {
  if (!response?.credential) return;
  const claims = decodeCredential(response.credential);
  if (!claims?.email) {
    setNote('Google did not send your account details. Try again.');
    return;
  }
  saveUser({
    name: claims.name || claims.email.split('@')[0],
    email: claims.email,
    picture: claims.picture || '',
  });
  render();
  setNote('');
  await askOwnerAccess(response.credential);
  document.dispatchEvent(new CustomEvent('rw:userchange', { detail: signedIn }));
}

function setNote(text) {
  const note = document.querySelector('#signin-note');
  if (note) note.textContent = text;
}

/** Shows the Google button, or a way forward when it cannot load. */
async function mountGoogleButton() {
  const holder = document.querySelector('#google-button');
  if (!holder) return;
  holder.replaceChildren();
  setNote('');

  const id = await getConfig();
  if (!id) {
    setNote('Sign-in is not ready yet. Try again later.');
    console.warn('Google sign-in needs a client ID in /auth.json.');
    return;
  }

  try {
    await loadGoogleScript();
    window.google.accounts.id.initialize({
      client_id: id,
      callback: onCredential,
      auto_select: false,
      cancel_on_tap_outside: true,
      ux_mode: 'popup',
    });
    window.google.accounts.id.renderButton(holder, {
      type: 'standard',
      theme: 'outline',
      size: 'large',
      shape: 'pill',
      text: 'continue_with',
      logo_alignment: 'center',
      width: 300,
    });
  } catch {
    setNote('Google sign-in could not load. Check your connection and try again.');
  }
}

function render() {
  if (!modal) return;
  const title = modal.querySelector('#signin-title');
  const copy = modal.querySelector('#signin-copy');
  const google = modal.querySelector('#google-button');
  const user = modal.querySelector('#signin-user');
  const cta = modal.querySelector('#signin-board');
  const fine = modal.querySelector('#signin-fine');

  if (signedIn) {
    title.textContent = 'You are signed in';
    copy.hidden = true;
    google.hidden = true;
    fine.hidden = true;
    setNote('');
    user.hidden = false;
    const name = user.querySelector('#signin-name');
    const email = user.querySelector('#signin-email');
    const avatar = user.querySelector('#signin-avatar');
    name.textContent = signedIn.name;
    email.textContent = signedIn.email;
    if (signedIn.picture) {
      avatar.src = signedIn.picture;
      avatar.hidden = false;
    } else {
      avatar.removeAttribute('src');
      avatar.hidden = true;
    }
    cta.hidden = false;
    return;
  }

  title.textContent = modal.dataset.title || 'Sign in to see the company';
  copy.textContent =
    modal.dataset.copy ||
    'Fresh roles keep the company hidden. Sign in with Google to see who is hiring and open the role.';
  copy.hidden = false;
  google.hidden = false;
  fine.hidden = false;
  user.hidden = true;
  cta.hidden = true;
  mountGoogleButton();
}

function openModal() {
  if (!modal) return;
  lastFocus = document.activeElement;
  modal.hidden = false;
  document.body.classList.add('lp-modal-open');
  render();
  const close = modal.querySelector('.lp-modal-close');
  (close ?? modalCard).focus();
}

function closeModal() {
  if (!modal || modal.hidden) return;
  modal.hidden = true;
  document.body.classList.remove('lp-modal-open');
  if (lastFocus instanceof HTMLElement && lastFocus.isConnected) lastFocus.focus();
  lastFocus = null;
}

function onKeydown(event) {
  if (event.key === 'Escape') {
    closeModal();
    return;
  }
  if (event.key !== 'Tab' || !modalCard) return;
  const focusable = [...modalCard.querySelectorAll('a[href], button:not([disabled]), iframe, [tabindex]:not([tabindex="-1"])')]
    .filter((node) => node.offsetParent !== null);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

export function initSignin() {
  modal = document.querySelector('#signin-modal');
  if (!modal) return;
  modalCard = modal.querySelector('.lp-modal-card');

  modal.addEventListener('click', (event) => {
    if (event.target.closest('[data-close]')) closeModal();
  });
  document.addEventListener('keydown', onKeydown);
}

export function openSignin() {
  if (!modal) initSignin();
  openModal();
}

export function closeSignin() {
  closeModal();
}
