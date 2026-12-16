const form = document.getElementById('login'),
  result = document.getElementById('result');
form.onsubmit = async (event) => {
  event.preventDefault();
  const submit = form.querySelector('button');
  submit.disabled = true;
  result.textContent = 'Signing in…';
  try {
    if (location.protocol !== 'https:')
      throw Error('HTTPS is required. Use the operator-approved secure address.');
    const data = Object.fromEntries(new FormData(form));
    const response = await fetch('/api/communication/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
    data.password = '';
    data.totp = '';
    const body = await response.json();
    if (!response.ok) throw Error(body.error || 'Sign-in failed');
    form.elements.password.value = '';
    form.elements.totp.value = '';
    location.replace('/communication');
  } catch (error) {
    result.textContent = error.message;
    form.elements.password.value = '';
    form.elements.totp.value = '';
  } finally {
    submit.disabled = false;
  }
};
