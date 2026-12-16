export const sessionAuth = !!document.querySelector('meta[name="hub-auth"][content="session"]');
export let sessionInfo = null;
let csrf = '';
let elevatedUntil = 0;
if (sessionAuth) {
  const response = await fetch('/api/communication/auth/session', { credentials: 'same-origin' });
  if (!response.ok) {
    location.replace('/hub-login');
    throw Error('Sign in required');
  }
  const body = await response.json();
  sessionInfo = body.user;
  csrf = body.csrf;
  elevatedUntil = body.stepUpUntil ?? 0;
}
export function sessionHeaders(method = 'GET') {
  return sessionAuth && !['GET', 'HEAD'].includes(method.toUpperCase()) ? { 'x-csrf-token': csrf } : {};
}
export async function authRequest(path, body) {
  const r = await fetch('/api/communication/auth/' + path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', ...sessionHeaders('POST') },
    body: JSON.stringify(body ?? {}),
  });
  const value = await r.json();
  if (!r.ok) throw Error(value.error || 'Authorization failed');
  return value;
}
export async function ensureStepUp() {
  if (!sessionAuth) return;
  if (elevatedUntil > Date.now()) return;
  return new Promise((resolve, reject) => {
    const d = document.createElement('dialog');
    d.className = 'media-dialog';
    const form = document.createElement('form');
    form.className = 'feedback-form';
    const title = document.createElement('strong');
    title.textContent = 'Confirm Owner authorization';
    const password = document.createElement('input');
    password.type = 'password';
    password.autocomplete = 'current-password';
    password.placeholder = 'Your password';
    password.required = true;
    const otp = document.createElement('input');
    otp.type = 'password';
    otp.autocomplete = 'one-time-code';
    otp.placeholder = 'Authenticator / recovery code if enabled';
    const submit = document.createElement('button');
    submit.type = 'submit';
    submit.textContent = 'Confirm';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    const status = document.createElement('p');
    let done = false;
    cancel.onclick = () => d.close();
    d.addEventListener(
      'close',
      () => {
        password.value = '';
        otp.value = '';
        d.remove();
        if (!done) reject(Error('Owner confirmation cancelled'));
      },
      { once: true },
    );
    form.append(title, password, otp, submit, cancel, status);
    form.onsubmit = async (event) => {
      event.preventDefault();
      submit.disabled = true;
      try {
        const value = await authRequest('step-up', { password: password.value, totp: otp.value });
        password.value = '';
        otp.value = '';
        elevatedUntil = Date.now() + value.validForSeconds * 1000;
        done = true;
        d.close();
        resolve();
      } catch (error) {
        status.textContent = error.message;
        password.value = '';
        otp.value = '';
      } finally {
        submit.disabled = false;
      }
    };
    d.append(form);
    document.body.append(d);
    d.showModal();
    password.focus();
  });
}
export async function logout(all = false) {
  if (all) await ensureStepUp();
  await authRequest(all ? 'revoke-sessions' : 'logout', {});
  location.assign('/hub-login');
}
