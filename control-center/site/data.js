/* Azure SQL workspace API, authenticated with the portal session cookie. */
(() => {
  'use strict';
  const collections = ['customers', 'staff', 'connections', 'pipelines', 'runs'];

  function error(status, message) {
    return Object.assign(new Error(message), { status });
  }

  function validIdentity(identity) {
    if (!identity || typeof identity.username !== 'string' || !identity.username.trim() ||
        !['operator', 'staff'].includes(identity.role)) throw error(401, 'Sign in again to open the workspace.');
    return { role: identity.role, username: identity.username, customerId: identity.customerId };
  }

  function textValue(value, field, max, optional = false) {
    const text = typeof value === 'string' ? value.trim() : '';
    if ((!optional && !text) || text.length > max)
      throw error(400, 'Enter a valid ' + field + ' (up to ' + max + ' characters).');
    return text;
  }

  function idValue(value) {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value))
      throw error(400, 'Choose an item from the workspace.');
    return value;
  }

  function flag(value) {
    if (typeof value !== 'boolean') throw error(400, 'Choose a valid status.');
    return value;
  }

  function passwordBody(payload) {
    if (typeof payload.password !== 'string' || payload.password.length < 15 || payload.password.length > 128)
      throw error(400, 'Use a password of 15–128 characters.');
    return { password: payload.password };
  }

  function connectionFields(payload) {
    const raw = textValue(payload.baseUrl, 'HTTPS base URL', 2048);
    const invalid = () => error(400, 'Use an HTTPS base URL without credentials, query or fragment.');
    if (!/^https:\/\//i.test(raw) || /[\s?#\\]/.test(raw) || /^https:\/\/[^/]*@/i.test(raw)) throw invalid();
    let url;
    try { url = new URL(raw); } catch { throw invalid(); }
    if (!url.hostname || url.username || url.password || url.protocol !== 'https:') throw invalid();
    if (!['none','apiKey','oauth2','signed'].includes(payload.authType)) throw error(400, 'Select an authentication type.');
    return { name: textValue(payload.name,'name',160), baseUrl: url.href, authType: payload.authType };
  }

  function plan(action, input, identity) {
    if (action !== 'startRun' && identity.role !== 'operator') throw error(403, 'Operator access is required.');
    const p = input || {};
    const resource = (group, suffix) => '/' + group + '/' + idValue(p.id) + '/' + suffix;
    const name = () => textValue(p.name, 'name', 160);
    const definition = () => {
      const fields = { name: name(), description: textValue(p.description, 'description', 800, true) };
      if (action === 'createPipeline' || Object.hasOwn(p, 'connectionId')) fields.connectionId = p.connectionId == null ? null : idValue(p.connectionId);
      return fields;
    };
    switch (action) {
      case 'createCustomer': {
        const key = textValue(p.key, 'customer key', 64).toLowerCase();
        if (!/^[a-z0-9][a-z0-9_-]*$/.test(key)) throw error(400, 'Use letters, digits, hyphens or underscores for the customer key.');
        return ['/customers', { key, name: name() }];
      }
      case 'updateCustomer': return [resource('customers','edit'), { name: name() }];
      case 'createStaff': {
        const username = textValue(p.username, 'username', 128).toLowerCase();
        if (!/^[a-z0-9._@+-]+$/.test(username)) throw error(400, 'Enter a valid username.');
        return ['/staff', { customerId: idValue(p.customerId), displayName: textValue(p.displayName, 'staff name', 160), username, ...passwordBody(p) }];
      }
      case 'setStaffEnabled': return [resource('staff','status'), { enabled: flag(p.enabled) }];
      case 'resetStaffPassword': return [resource('staff','password'), passwordBody(p)];
      case 'createConnection': return ['/connections', { customerId: idValue(p.customerId), ...connectionFields(p) }];
      case 'updateConnection': return [resource('connections','edit'), connectionFields(p)];
      case 'setConnectionEnabled': return [resource('connections','status'), { enabled: flag(p.enabled) }];
      case 'createPipeline': return ['/pipelines', { customerId: idValue(p.customerId), ...definition() }];
      case 'updatePipeline': return [resource('pipelines','edit'), definition()];
      case 'setApproval': return [resource('pipelines','approval'), { approved: flag(p.approved) }];
      case 'startRun': {
        if (typeof p.requestId !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(p.requestId))
          throw error(400, 'A request identifier is required to start a run.');
        return [resource('pipelines','runs'), { requestId: p.requestId.toLowerCase() }];
      }
      default: throw error(400, 'Unknown workspace action.');
    }
  }

  async function api(path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    const options = { credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store',
      referrerPolicy: 'same-origin', signal: controller.signal, headers: { Accept: 'application/json' } };
    if (body !== undefined) {
      options.method = 'POST';
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    try {
      const response = await fetch('/api/workspace' + path, options);
      const json = (response.headers.get('content-type') || '').toLowerCase().includes('application/json');
      if (!response.ok) {
        const fallback = {
          400: 'Check the form and try again.', 401: 'Your session has expired. Sign in again.',
          403: 'You do not have access to this action.', 404: 'The workspace service or record was not found.',
          409: 'The record changed. Refresh and try again.', 429: 'Please wait before trying again.'
        };
        const detail = json ? await response.json().catch(() => null) : null;
        throw error(response.status, typeof detail?.error === 'string' && detail.error.length <= 360
          ? detail.error : fallback[response.status] || 'The workspace service is temporarily unavailable.');
      }
      if (response.status === 204) return null;
      if (!json) throw error(502, 'The workspace service returned an unexpected response.');
      try { return await response.json(); }
      catch { throw error(502, 'The workspace service returned invalid JSON.'); }
    } catch (e) {
      if (typeof e.status === 'number') throw e;
      throw error(0, 'Unable to confirm the request. Check your connection and try again.');
    } finally { clearTimeout(timer); }
  }

  function checkedSnapshot(value, user) {
    if (!value || collections.some(name => !Array.isArray(value[name])))
      throw error(502, 'The workspace service returned incomplete data.');
    for (const group of collections) {
      for (const row of value[group]) {
        if (typeof row?.id !== 'string' || !row.id || (group !== 'customers' && typeof row.customerId !== 'string'))
          throw error(502, 'The workspace service returned an invalid record.');
        if (group === 'runs' && (typeof row.status !== 'string' || !row.status.trim() || typeof row.pipelineId !== 'string'))
          throw error(502, 'The workspace service returned an invalid run.');
        if (user.role === 'staff' && (group === 'staff' || group === 'connections' || (group === 'customers' ? row.id : row.customerId) !== user.customerId ||
            (group === 'pipelines' && !row.approved))) throw error(403, 'The response does not match your workspace.');
      }
    }
    if (user.role === 'staff') {
      const approved = new Set(value.pipelines.map(row => row.id));
      if (value.runs.some(row => !approved.has(row.pipelineId))) {
        throw error(403, 'The run history does not match your approved pipelines.');
      }
    }
    return Object.fromEntries(collections.map(name => [name, value[name]]));
  }

  function create({ identity }) {
    const user = validIdentity(identity);
    return {
      async load() {
        return checkedSnapshot(await api(''), user);
      },
      async mutate(action, payload) {
        const [path, body] = plan(action, payload, user);
        return api(path, body);
      }
    };
  }
  window.AirpcData = Object.freeze({ create });
})();
