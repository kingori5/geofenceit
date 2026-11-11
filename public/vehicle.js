(function () {
  const $ = (id) => document.getElementById(id);

  async function api(url, opts = {}) {
    const o = { method: opts.method || 'GET', headers: { 'Content-Type': 'application/json' } };
    if (o.method === 'POST') o.body = JSON.stringify(opts.body || {});
    const res = await fetch(url, o);
    if (res.status === 401) { location.href = '/login.html'; throw new Error('Not signed in.'); }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Something went wrong. Try again.');
    return data;
  }

  const fail = (msg) => { $('form-error').textContent = msg; $('form-error').hidden = !msg; };
  let items = [];

  $('logout').onclick = async (e) => {
    e.preventDefault();
    try { await api('/api/logout', { method: 'POST' }); } finally { location.href = '/login.html'; }
  };

  $('v-show').onchange = (e) => { $('v-key').type = e.target.checked ? 'text' : 'password'; };

  function render() {
    const ul = $('vehicles');
    ul.replaceChildren();
    items.forEach((v) => {
      const li = document.createElement('li');
      li.className = 'vehicle';

      const head = document.createElement('div');
      head.className = 'vehicle-head';

      const info = document.createElement('div');
      const title = document.createElement('div');
      const name = document.createElement('span'); name.className = 'vehicle-name'; name.textContent = v.name;
      const plate = document.createElement('span'); plate.className = 'plate'; plate.textContent = v.plate;
      title.append(name, plate);
      const meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = 'API key: ••••' + v.key_hint + ' · added ' +
        new Date(v.created_at.replace(' ', 'T') + 'Z').toLocaleDateString();
      info.append(title, meta);

      const result = document.createElement('pre');
      result.className = 'result'; result.hidden = true;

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
      actions.append(check, del);

      head.append(info, actions);
      li.append(head, result);
      ul.appendChild(li);
    });
    $('count').textContent = items.length ? '(' + items.length + ')' : '';
    $('empty').hidden = items.length > 0;
    $('empty').textContent = 'No vehicles yet. Add your first tracker above.';
  }

  async function load() {
    try { items = await api('/api/vehicles'); render(); }
    catch (e) { $('empty').hidden = false; $('empty').textContent = e.message; }
  }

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

  async function remove(v) {
    if (!confirm('Remove "' + v.name + '" (' + v.plate + ')? Its API key will be deleted.')) return;
    try { await api('/api/vehicles/' + v.id, { method: 'DELETE' }); await load(); }
    catch (e) { alert(e.message); }
  }

  $('vehicle-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    fail('');
    const name = $('v-name').value.trim();
    const plate = $('v-plate').value.trim();
    const apiKey = $('v-key').value.trim();
    if (!name || !plate || !apiKey) return fail('Fill in the vehicle name, plate number and API key.');
    const btn = e.target.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      await api('/api/vehicles', { method: 'POST', body: { name, plate, apiKey } });
      e.target.reset();
      $('v-key').type = 'password';
      await load();
    } catch (err) { fail(err.message); }
    finally { btn.disabled = false; }
  });

  load();
})();