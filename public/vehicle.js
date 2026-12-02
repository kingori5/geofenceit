(function () {
  const $ = (id) => document.getElementById(id);

  // Handles communication with the backend API
  async function api(url, opts = {}) {
    const o = { method: opts.method || 'GET', headers: { 'Content-Type': 'application/json' } };
    if (o.method === 'POST') o.body = JSON.stringify(opts.body || {});
    const res = await fetch(url, o);

    // Redirects users who are not signed in
    if (res.status === 401) { location.href = '/login.html'; throw new Error('Not signed in.'); }

    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Something went wrong. Try again.');
    return data;
  }

  // Displays error messages on the form
  const fail = (msg) => { $('form-error').textContent = msg; $('form-error').hidden = !msg; };
  let items = [];

  // Logs the user out of the system
  $('logout').onclick = async (e) => {
    e.preventDefault();
    try { await api('/api/logout', { method: 'POST' }); } finally { location.href = '/login.html'; }
  };

  // Shows or hides the vehicle API key
  $('v-show').onchange = (e) => { $('v-key').type = e.target.checked ? 'text' : 'password'; };

  // Displays the registered vehicles on the page
  function render() {
    const ul = $('vehicles');
    ul.replaceChildren();
    items.forEach((v) => {
      const li = document.createElement('li');
      li.className = 'vehicle';

      // Displays vehicle name and registration details
      const head = document.createElement('div');
      head.className = 'vehicle-head';

      const info = document.createElement('div');
      const title = document.createElement('div');
      const name = document.createElement('span'); name.className = 'vehicle-name'; name.textContent = v.name;
      const plate = document.createElement('span'); plate.className = 'plate'; plate.textContent = v.plate;
      title.append(name, plate);
      const meta = document.createElement('div');
      meta.className = 'meta';

      // Displays the API key hint and date the vehicle was added
      meta.textContent = 'API key: ••••' + v.key_hint + ' · added ' +
        new Date(v.created_at.replace(' ', 'T') + 'Z').toLocaleDateString();
      info.append(title, meta);

      const result = document.createElement('pre');
      result.className = 'result'; result.hidden = true;

      // Creates buttons for vehicle actions
      const actions = document.createElement('div');
      actions.className = 'actions';
      const check = document.createElement('button');
      check.type = 'button'; check.textContent = 'Check location';
      check.onclick = () => checkLocation(v, check, result);
      const view = document.createElement('button');
      view.type = 'button'; view.textContent = 'View location';
      view.onclick = () => { location.href = '/home?vehicle=' + encodeURIComponent(v.id); };
      const del = document.createElement('button');
      del.type = 'button'; del.textContent = 'Delete'; del.className = 'del';
      del.onclick = () => remove(v);
      actions.append(check, view, del);

      head.append(info, actions);
      li.append(head, result);
      ul.appendChild(li);
    });

    // Updates the vehicle count and empty-list message
    $('count').textContent = items.length ? '(' + items.length + ')' : '';
    $('empty').hidden = items.length > 0;
    $('empty').textContent = 'No vehicles yet. Add your first tracker above.';
  }

  // Loads the registered vehicles from the backend
  async function load() {
    try { items = await api('/api/vehicles'); render(); }
    catch (e) { $('empty').hidden = false; $('empty').textContent = e.message; }
  }

  // Retrieves and displays the vehicle's current location
  async function checkLocation(v, btn, out) {
    btn.disabled = true; btn.textContent = 'Checking…';
    out.hidden = false; out.className = 'result'; out.textContent = 'Contacting tracker (may take a few seconds)…';
    try {
      const data = await api('/api/vehicles/' + v.id + '/location');
      out.textContent = JSON.stringify(data, null, 2);
    } catch (e) {
      out.className = 'result bad'; out.textContent = e.message;
    } finally {
      btn.disabled = false; btn.textContent = 'Check location';
    }
  }

  // Removes a vehicle and its API key
  async function remove(v) {
    if (!confirm('Remove "' + v.name + '" (' + v.plate + ')? Its API key will be deleted.')) return;
    try { await api('/api/vehicles/' + v.id, { method: 'DELETE' }); await load(); }
    catch (e) { alert(e.message); }
  }

  // Handles submission of the vehicle registration form
  $('vehicle-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    fail('');
    const name = $('v-name').value.trim();
    const plate = $('v-plate').value.trim();
    const apiKey = $('v-key').value.trim();

    // Checks that all required vehicle details have been entered
    if (!name || !plate || !apiKey) return fail('Fill in the vehicle name, plate number and API key.');

    const btn = e.target.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      // Sends the new vehicle details to the backend
      await api('/api/vehicles', { method: 'POST', body: { name, plate, apiKey } });
      e.target.reset();
      $('v-key').type = 'password';
      await load();
    } catch (err) { fail(err.message); }
    finally { btn.disabled = false; }
  });

  // Loads the vehicle list when the page opens
  load();
})();