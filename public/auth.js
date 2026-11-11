(function () {
  const $ = (id) => document.getElementById(id);

  async function post(url, body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Something went wrong. Try again.');
    return data;
  }

  function showError(message) {
    const el = $('form-error');
    el.textContent = message;
    el.hidden = false;
  }

  // Show / hide password
  const toggle = $('show-password');
  if (toggle) {
    toggle.addEventListener('change', () => {
      document.querySelectorAll('input[data-pw]').forEach((i) => {
        i.type = toggle.checked ? 'text' : 'password';
      });
    });
  }

  function handleSubmit(form, getPayload, url) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      $('form-error').hidden = true;
      const button = form.querySelector('button[type="submit"]');
      try {
        const payload = getPayload();
        button.disabled = true;
        await post(url, payload);
        const next = new URLSearchParams(location.search).get('next');
        window.location.href = next && /^\/(?!\/)[\w\-\/]*$/.test(next) ? next : '/home';
      } catch (err) {
        showError(err.message);
        button.disabled = false;
      }
    });
  }

  // Sign in
  const loginForm = $('login-form');
  if (loginForm) {
    handleSubmit(loginForm, () => {
      const identifier = $('identifier').value.trim();
      const password = $('password').value;
      if (!identifier || !password) throw new Error('Enter your email or username and password.');
      return { identifier, password };
    }, '/api/login');
  }

  // Register
  const registerForm = $('register-form');
  if (registerForm) {
    handleSubmit(registerForm, () => {
      const email = $('email').value.trim();
      const username = $('username').value.trim();
      const password = $('password').value;
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw new Error('Enter a valid email address.');
      if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) throw new Error('Username must be 3-20 characters: letters, numbers or underscores.');
      if (password.length < 8) throw new Error('Password must be at least 8 characters.');
      if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) throw new Error('Password needs at least one letter and one number.');
      if (password !== $('confirm').value) throw new Error('Passwords do not match.');
      return { email, username, password };
    }, '/api/register');
  }

  // Geofence page: greeting + sign out
  const welcome = $('welcome-name');
  if (welcome) {
    fetch('/api/me')
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((user) => { welcome.textContent = user.username; })
      .catch(() => { window.location.href = '/login.html'; });
  }

  const logout = $('logout');
  if (logout) {
    logout.addEventListener('click', async (e) => {
      e.preventDefault();
      try { await post('/api/logout'); } finally { window.location.href = '/login.html'; }
    });
  }
})();