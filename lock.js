// PocketBudget — optional app lock (PIN + fingerprint / Windows Hello). Set per device, never synced.
// The PIN is stored only as a salted hash. Fingerprint uses the device's own biometric check.
import * as db from './db.js';
import { icon, esc, confirmSheet, toast } from './ui.js';

const KEY = 'lock';
let cfg = null;            // { pinHash, salt, cred, timeout }
let lockedAt = 0, hiddenAt = 0, fails = 0, waitUntil = 0;
let onUnlock = null;

const enc = new TextEncoder();
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
async function hashPin(pin, saltB64) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: unb64(saltB64), iterations: 150000 }, key, 256);
  return b64(bits);
}

export async function load() { cfg = await db.getMeta(KEY, null); return cfg; }
export const enabled = () => !!(cfg && cfg.pinHash);
export const hasBiometric = () => !!(cfg && cfg.cred);
export const timeoutMin = () => (cfg ? cfg.timeout ?? 1 : 1);

export async function biometricAvailable() {
  try { return !!(window.PublicKeyCredential && await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()); }
  catch (e) { return false; }
}

export async function setPin(pin) {
  const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
  cfg = { ...(cfg || { timeout: 1 }), salt, pinHash: await hashPin(pin, salt) };
  await db.setMeta(KEY, cfg);
}
export async function checkPin(pin) { return !!cfg && (await hashPin(pin, cfg.salt)) === cfg.pinHash; }
export async function setTimeoutMin(m) { cfg = { ...cfg, timeout: m }; await db.setMeta(KEY, cfg); }
export async function disable() { cfg = null; await db.setMeta(KEY, null); }

export async function enrolBiometric() {
  const cred = await navigator.credentials.create({ publicKey: {
    challenge: crypto.getRandomValues(new Uint8Array(32)),
    rp: { name: 'PocketBudget' },
    user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'PocketBudget', displayName: 'PocketBudget' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
    authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'discouraged' },
    timeout: 60000, attestation: 'none',
  } });
  cfg = { ...cfg, cred: b64(cred.rawId) };
  await db.setMeta(KEY, cfg);
}
export async function removeBiometric() { const { cred, ...rest } = cfg; cfg = rest; await db.setMeta(KEY, cfg); }
async function verifyBiometric() {
  const r = await navigator.credentials.get({ publicKey: {
    challenge: crypto.getRandomValues(new Uint8Array(32)),
    allowCredentials: [{ type: 'public-key', id: unb64(cfg.cred), transports: ['internal'] }],
    userVerification: 'required', timeout: 60000,
  } });
  return !!r;
}

// ---------- PIN pad (used for the lock screen and for setting a PIN) ----------
function padHTML(title, sub, { bio = false, forgot = false, cancel = false } = {}) {
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', bio ? 'bio' : '', '0', 'del'];
  return `<div class="lock-card" role="dialog" aria-modal="true" aria-labelledby="lock-title">
    <span class="brand-mark lock-mark">${icon('lock', 22)}</span>
    <h2 id="lock-title">${esc(title)}</h2><p class="lock-sub">${esc(sub)}</p>
    <div class="pin-dots" aria-live="polite">${'<i></i>'.repeat(4)}</div>
    <p class="lock-msg" role="alert"></p>
    <div class="pin-pad">${keys.map(k => k === '' ? '<span></span>'
      : k === 'del' ? `<button type="button" class="pin-key ghost" data-k="del" aria-label="Delete">⌫</button>`
      : k === 'bio' ? `<button type="button" class="pin-key ghost" data-k="bio" aria-label="Use fingerprint">${icon('fingerprint', 26)}</button>`
      : `<button type="button" class="pin-key" data-k="${k}">${k}</button>`).join('')}</div>
    <div class="lock-foot">${cancel ? '<button type="button" class="text-link" data-act="cancel">Cancel</button>' : ''}${forgot ? '<button type="button" class="text-link" data-act="forgot">Forgot PIN?</button>' : ''}</div>
  </div>`;
}

/** Shows a PIN pad. `onPin(pin)` returns true to close, a string to show as an error, or false. */
function pinPad(host, { title, sub, len = 4, bio, forgot, cancel, onPin, onBio, onForgot, onCancel }) {
  let pin = '';
  host.innerHTML = padHTML(title, sub, { bio, forgot, cancel });
  const dots = host.querySelector('.pin-dots'), msg = host.querySelector('.lock-msg');
  const draw = () => { dots.innerHTML = '<i class="on"></i>'.repeat(pin.length) + '<i></i>'.repeat(Math.max(0, len - pin.length)); };
  const shake = text => { msg.textContent = text || ''; dots.classList.remove('shake'); void dots.offsetWidth; dots.classList.add('shake'); };
  const press = async k => {
    if (k === 'del') { pin = pin.slice(0, -1); draw(); return; }
    if (k === 'bio') { onBio && onBio(); return; }
    if (Date.now() < waitUntil) { shake(`Too many tries — wait ${Math.ceil((waitUntil - Date.now()) / 1000)} s`); return; }
    if (pin.length >= len) return;
    pin += k; draw();
    if (pin.length === len) {
      const r = await onPin(pin);
      if (r === true) return;
      pin = ''; draw(); if (typeof r === 'string') shake(r);
    }
  };
  host.querySelectorAll('[data-k]').forEach(b => b.addEventListener('click', () => press(b.dataset.k)));
  host.querySelector('[data-act="forgot"]')?.addEventListener('click', () => onForgot && onForgot());
  host.querySelector('[data-act="cancel"]')?.addEventListener('click', () => onCancel && onCancel());
  const keyh = e => { if (!host.isConnected || host.hidden) return; if (/^\d$/.test(e.key)) press(e.key); else if (e.key === 'Backspace') press('del'); else if (e.key === 'Escape' && cancel) onCancel && onCancel(); };
  document.addEventListener('keydown', keyh);
  draw();
  return () => document.removeEventListener('keydown', keyh);
}

// ---------- lock screen ----------
function overlay() {
  let el = document.getElementById('lock-screen');
  if (!el) { el = document.createElement('div'); el.id = 'lock-screen'; el.className = 'lock-screen'; el.hidden = true; document.body.appendChild(el); }
  return el;
}
export function isLocked() { const el = document.getElementById('lock-screen'); return !!el && !el.hidden; }

/** Lock the app now. Resolves when unlocked. */
export function lockNow({ forgot } = {}) {
  if (!enabled()) return Promise.resolve();
  if (isLocked()) return new Promise(r => { const prev = onUnlock; onUnlock = () => { prev && prev(); r(); }; });
  document.body.classList.add('locked');
  const el = overlay(); el.hidden = false; lockedAt = Date.now();
  return new Promise(resolve => {
    let cleanup = () => {};
    const done = () => { cleanup(); el.hidden = true; el.innerHTML = ''; document.body.classList.remove('locked'); fails = 0; const f = onUnlock; onUnlock = null; f && f(); resolve(); };
    onUnlock = null;
    const tryBio = async () => { try { if (await verifyBiometric()) done(); } catch (e) { /* cancelled */ } };
    cleanup = pinPad(el, {
      title: 'PocketBudget is locked', sub: hasBiometric() ? 'Enter your PIN or use your fingerprint' : 'Enter your PIN', bio: hasBiometric(), forgot: true,
      onPin: async pin => {
        if (await checkPin(pin)) { done(); return true; }
        fails++; if (fails >= 5) { waitUntil = Date.now() + 30000; fails = 0; return 'Too many tries — wait 30 seconds'; }
        return 'Wrong PIN';
      },
      onBio: tryBio,
      onForgot: () => forgot && forgot(done),
    });
    if (hasBiometric()) setTimeout(tryBio, 300);
  });
}

/** Relock after the app has been in the background for longer than the chosen time. */
export function watch() {
  document.addEventListener('visibilitychange', () => {
    if (!enabled()) return;
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now();
      if (timeoutMin() === 0) document.body.classList.add('locked'); // cover the screen in the app switcher
    } else if (hiddenAt && Date.now() - hiddenAt >= timeoutMin() * 60000) { hiddenAt = 0; lockNow(window.__pbForgot ? { forgot: window.__pbForgot } : {}); }
    else if (document.body.classList.contains('locked') && document.getElementById('lock-screen')?.hidden) document.body.classList.remove('locked');
  });
}

/** Ask for a new PIN twice (used by Settings). Resolves with the PIN or null. */
export function askNewPin() {
  const el = overlay(); el.hidden = false; document.body.classList.add('locked');
  return new Promise(resolve => {
    let first = null, cleanup = () => {};
    const close = v => { cleanup(); el.hidden = true; el.innerHTML = ''; document.body.classList.remove('locked'); resolve(v); };
    const step = () => {
      cleanup();
      cleanup = pinPad(el, {
        title: first ? 'Enter it again' : 'Choose a 4-digit PIN', sub: first ? 'To make sure it’s right' : 'You’ll use it to open PocketBudget on this device', cancel: true,
        onPin: async pin => { if (!first) { first = pin; step(); return true; } if (pin === first) { close(pin); return true; } first = null; step(); setTimeout(() => { const m = el.querySelector('.lock-msg'); if (m) m.textContent = 'The PINs didn’t match — try again'; }, 0); return true; },
        onCancel: () => close(null),
      });
    };
    step();
  });
}
/** Ask for the current PIN (to change or turn off the lock). */
export function askCurrentPin(reason) {
  const el = overlay(); el.hidden = false; document.body.classList.add('locked');
  return new Promise(resolve => {
    let cleanup = () => {};
    const close = v => { cleanup(); el.hidden = true; el.innerHTML = ''; document.body.classList.remove('locked'); resolve(v); };
    cleanup = pinPad(el, { title: 'Enter your current PIN', sub: reason, cancel: true,
      onPin: async pin => (await checkPin(pin)) ? (close(true), true) : 'Wrong PIN', onCancel: () => close(false) });
  });
}
