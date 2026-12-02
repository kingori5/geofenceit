(function () {
  // Short form for selecting HTML elements
  const $ = (id) => document.getElementById(id);

  // ---------- Sending data to the server ----------

  // Sends form data to the backend and receives a response
  async function post(url, body) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });

    // Reads the server response
    const data = await res.json().catch(() => ({}));

    // Displays an error if the request fails
    if (!res.ok) throw new Error(data.error || 'Something went wrong. Try again.');
    return data;
  }

  // Displays error messages on the form
  function showError(message) {
    const el = $('form-error');
    el.textContent = message;
    el.hidden = false;
  }

  // ---------- Show / hide password ----------

  // Allows users to view or hide their password
  const toggle = $('show-password');
  if (toggle) {
    toggle.addEventListener('change', () => {
      document.querySelectorAll('input[data-pw]').forEach((i) => {
        i.type = toggle.checked ? 'text' : 'password';
      });
    });
  }

  // ---------- Login and registration forms ----------

  // Handles form submission, validation and server requests
  function handleSubmit(form, getPayload, url) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();                 // Prevents normal form submission
      $('form-error').hidden = true;      // Clears previous errors
      const button = form.querySelector('button[type="submit"]');
      try {
        const payload = getPayload();     // Gets and validates form data
        button.disabled = true;           // Prevents multiple submissions
        await post(url, payload);
        window.location.href = '/geofence';   // Redirects after successful submission
      } catch (err) {
        showError(err.message);
        button.disabled = false;          // Allows the user to try again
      }
    });
  }

  // ---------- User login ----------

  // Collects and validates login details
  const loginForm = $('login-form');
  if (loginForm) {
    handleSubmit(loginForm, () => {
      const identifier = $('identifier').value.trim();   // Gets email or username
      const password = $('password').value;               // Gets password

      // Checks that both fields have been filled
      if (!identifier || !password) throw new Error('Enter your email or username and password.');
      return { identifier, password };
    }, '/api/login');
  }

  // ---------- User registration ----------

  // Collects and validates new user details
  const registerForm = $('register-form');
  if (registerForm) {
    handleSubmit(registerForm, () => {                    
      const email = $('email').value.trim();
      const username = $('username').value.trim();
      const password = $('password').value;

      // Validates the email address format
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw new Error('Enter a valid email address.');

      // Checks username length and allowed characters
      if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) throw new Error('Username must be 3-20 characters: letters, numbers or underscores.');

      // Checks password length and requirements
      if (password.length < 8) throw new Error('Password must be at least 8 characters.');
      if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) throw new Error('Password needs at least one letter and one number.');

      // Checks whether the passwords match
      if (password !== $('confirm').value) throw new Error('Passwords do not match.');
      return { email, username, password };
    }, '/api/register');
  }

  // ---------- Geofence page: greeting ----------

  // Retrieves the logged-in user's username from the server
  const welcome = $('welcome-name');
  if (welcome) {
    fetch('/api/me')
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((user) => { welcome.textContent = user.username; })

      // Redirects users who are not logged in
      .catch(() => { window.location.href = '/login.html'; });
  }

  // ---------- Geofence page: sign out ----------

  // Logs out the user and redirects to the login page
  const logout = $('logout');
  if (logout) {
    logout.addEventListener('click', async (e) => {
      e.preventDefault();                 // Prevents the default link action

      // Redirects to login after the logout request
      try { await post('/api/logout'); } finally { window.location.href = '/login.html'; }
    });
  }
})();