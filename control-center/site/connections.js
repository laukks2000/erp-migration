/* Tenant API registry. This screen stores connection metadata and never calls a customer's API. */
(() => {
  'use strict';

  const authMethods = {
    none: ['None', '无'],
    apiKey: ['API key', 'API 密钥'],
    oauth2: ['OAuth 2.0', 'OAuth 2.0'],
    signed: ['Signed requests', '请求签名']
  };

  function el(tag, css, ...children) {
    const node = document.createElement(tag);
    if (css) node.className = css;
    for (const child of children.flat()) if (child != null) node.append(child);
    return node;
  }

  function btn(label, css, action) {
    const node = el('button', css, label);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  }

  function select(name, pairs, current) {
    const node = el('select', 'input');
    node.name = name;
    for (const [key, label] of pairs) {
      const option = el('option', '', label);
      option.value = key;
      node.append(option);
    }
    node.value = current;
    return node;
  }

  function scoped(ctx, rows, key = 'customerId') {
    return ctx.customerId ? rows.filter(row => row[key] === ctx.customerId) : rows;
  }

  function customer(ctx, id) {
    return ctx.data.customers.find(row => row.id === id)?.name || ctx.t('Unavailable', '无法获取');
  }

  function method(ctx, code) {
    return Object.hasOwn(authMethods, code) ? ctx.t(...authMethods[code]) : ctx.t('Unknown', '未知');
  }

  function enabledBadge(ctx, value) {
    return el('span', value ? 'badge good' : 'badge neutral', value ? ctx.t('Enabled', '已启用') : ctx.t('Disabled', '已停用'));
  }

  function summary(pairs) {
    return el('dl', 'detail-grid', pairs.map(([label, value]) => el('div', '', el('dt', '', label), el('dd', '', value))));
  }

  function grid(caption, headings, rows, empty) {
    const head = el('tr');
    for (const label of headings) {
      const th = el('th', '', label);
      th.scope = 'col';
      head.append(th);
    }
    const body = el('tbody', '', rows.map(cells => el('tr', '', cells.map(value => el('td', '', value)))));
    if (!rows.length) {
      const td = el('td', 'empty', empty);
      td.colSpan = headings.length;
      body.append(el('tr', '', td));
    }
    const table = el('table', 'data-table', el('thead', '', head), body);
    table.setAttribute('aria-label', caption);
    const wrap = el('div', 'table-wrap', table);
    wrap.tabIndex = 0;
    wrap.setAttribute('role', 'region');
    wrap.setAttribute('aria-label', caption);
    return wrap;
  }

  function baseAddress(raw) {
    const text = raw.trim();
    if (!/^https:\/\/[^/]/i.test(text) || text.length > 2048 || /[?#\\\s]/.test(text)) return null;
    const authority = text.slice('https://'.length).split('/')[0];
    if (authority.includes('@')) return null;
    try {
      const url = new URL(text);
      return url.protocol === 'https:' && url.hostname && !url.username && !url.password ? text : null;
    } catch { return null; }
  }

  function input(name, type, limit, value) {
    const node = el('input', 'input');
    node.name = name;
    node.type = type;
    node.maxLength = limit;
    node.required = true;
    node.value = value || '';
    return node;
  }

  function field(label, node, hint) {
    return el('label', 'field', el('span', '', label), node, hint ? el('small', 'muted', hint) : null);
  }

  function formDialog(ctx, title, label, danger, build, success) {
    ctx.dialog(title, (body, close) => {
      const contents = el('div', 'form-grid');
      const message = el('p', 'feedback');
      message.setAttribute('role', 'alert');
      message.hidden = true;
      const cancel = btn(ctx.t('Cancel', '取消'), 'btn subtle', () => close());
      const submit = el('button', danger ? 'btn danger' : 'btn primary', label);
      submit.type = 'submit';
      const form = el('form', 'stack', contents, message, el('div', 'form-actions', cancel, submit));
      body.append(form);
      const request = build(contents);
      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (submit.disabled || !form.reportValidity()) return;
        submit.disabled = cancel.disabled = true;
        message.hidden = true;
        form.setAttribute('aria-busy', 'true');
        try {
          const [action, payload] = request();
          await ctx.act(action, payload);
          close();
          ctx.toast(success);
        } catch (err) {
          message.textContent = err?.message || ctx.t('Could not save this change. Try again.', '无法保存更改，请重试。');
          message.hidden = false;
        } finally {
          submit.disabled = cancel.disabled = false;
          form.removeAttribute('aria-busy');
        }
      });
    });
  }

  function edit(ctx, connection) {
    const t = ctx.t;
    const clients = scoped(ctx, ctx.data.customers, 'id');
    const title = connection ? t('Edit API connection', '编辑 API 连接') : t('Add API connection', '添加 API 连接');
    const action = connection ? t('Save changes', '保存更改') : t('Add connection', '添加连接');
    formDialog(ctx, title, action, false, fields => {
      const preferredId = clients.find(c => c.id === ctx.view.customer)?.id;
      const customerId = connection?.customerId || ctx.customerId || preferredId || (clients.length === 1 ? clients[0].id : '');
      const customerChoice = select('customerId', [['', t('Choose a customer', '选择客户')], ...clients.map(c => [c.id, c.name])], customerId);
      customerChoice.required = true;
      const name = input('name', 'text', 160, connection?.name);
      const address = input('baseUrl', 'url', 2048, connection?.baseUrl);
      address.autocapitalize = 'none';
      address.spellcheck = false;
      address.placeholder = 'https://erp.example.com/api';
      const authType = select('authType', Object.keys(authMethods).map(key => [key, method(ctx, key)]), connection?.authType || 'none');
      fields.append(connection ? summary([[t('Customer', '客户'), customer(ctx, customerId)]]) : field(t('Customer', '客户'), customerChoice),
        field(t('Connection name', '连接名称'), name),
        field(t('Base URL', '基础 URL'), address, t('Enter the HTTPS address without credentials, query parameters or a fragment.', '请输入 HTTPS 地址，去除凭据、查询参数及片段。')),
        field(t('Authentication method', '身份验证方式'), authType,
          t('Choose how this service authenticates. Your developer configures credentials on the server.', '选择此服务的身份验证方式。凭据由开发人员在服务器端配置。')));
      return () => {
        const value = name.value.trim();
        if (!value) { name.focus(); throw new Error(t('Enter a connection name.', '请输入连接名称。')); }
        const url = baseAddress(address.value);
        if (!url) {
          address.focus();
          throw new Error(t('Use an absolute HTTPS URL without a username, password, query or fragment.', '请填写完整的 HTTPS 地址，去除用户名、密码、查询参数及片段。'));
        }
        const common = {name: value, baseUrl: url, authType: authType.value};
        return connection ? ['updateConnection', {id: connection.id, ...common}]
          : ['createConnection', {customerId: customerChoice.value, ...common}];
      };
    }, t('API connection saved.', '已保存 API 连接。'));
  }

  function changeState(ctx, connection) {
    const t = ctx.t;
    const enabled = !connection.enabled;
    const action = enabled ? t('Enable connection', '启用连接') : t('Disable connection', '停用连接');
    formDialog(ctx, action, action, !enabled, fields => {
      fields.append(el('p', '', enabled
        ? t('Allow this connection to be used for new pipeline runs?', '是否允许新管道任务使用此连接？')
        : t('Stop new pipeline runs from using this connection?', '是否禁止新管道任务使用此连接？')),
        summary([[t('Connection', '连接'), connection.name], [t('Customer', '客户'), customer(ctx, connection.customerId)]]));
      return () => ['setConnectionEnabled', {id: connection.id, enabled}];
    }, t('Connection status updated.', '已更新连接状态。'));
  }

  function detail(ctx, item) {
    const t = ctx.t;
    const host = ctx.page(item.name, customer(ctx, item.customerId),
      btn(t('Edit connection', '编辑连接'), 'btn primary', () => edit(ctx, item)));
    const pipelines = ctx.data.pipelines.filter(p => p.customerId === item.customerId && p.connectionId === item.id);
    host.append(btn(t('← API connections', '← API 连接'), 'btn subtle', () => { delete ctx.view.detailId; connections(ctx); }),
      el('section', 'panel stack', el('h2', '', t('Connection details', '连接详情')),
        summary([[t('Base URL', '基础 URL'), item.baseUrl], [t('Authentication method', '身份验证方式'), method(ctx, item.authType)],
          [t('Customer', '客户'), customer(ctx, item.customerId)], [t('Availability', '可用状态'), enabledBadge(ctx, item.enabled)]]),
        el('div', 'form-actions', btn(item.enabled ? t('Disable connection', '停用连接') : t('Enable connection', '启用连接'),
          item.enabled ? 'btn danger' : 'btn primary', () => changeState(ctx, item)))),
      el('section', 'panel stack', el('h2', '', t('Pipelines using this API', '使用此 API 的管道')),
        grid(t('Pipelines using this API', '使用此 API 的管道'), [t('Pipeline', '管道'), t('Staff approval', '员工运行权限')],
          pipelines.map(p => [p.name, p.approved ? t('Approved', '已批准') : t('Unapproved', '未获批准')]),
          t('No pipelines are assigned to this connection.', '此连接尚未分配管道。'))));
  }

  function connections(ctx) {
    const t = ctx.t;
    if (ctx.identity?.role !== 'operator') {
      ctx.page(t('Operator access required', '仅运营管理员可访问'), t('Return to your workspace to see your pipelines.', '请返回您的工作区查看管道。'));
      return;
    }
    const clients = scoped(ctx, ctx.data.customers, 'id');
    const items = scoped(ctx, ctx.data.connections);
    const current = items.find(c => c.id === ctx.view.detailId);
    if (current) { detail(ctx, current); return; }
    delete ctx.view.detailId;
    const create = btn(t('Add API connection', '添加 API 连接'), 'btn primary', () => edit(ctx));
    create.disabled = !clients.length;
    const host = ctx.page(t('API connections', 'API 连接'),
      t('Manage the endpoints and authentication methods used by each customer.', '管理各客户使用的 API 端点及身份验证方式。'), create);
    const search = input('search', 'search', 2048, ctx.view.search);
    search.required = false;
    search.placeholder = t('Search name or endpoint', '搜索名称或端点');
    search.setAttribute('aria-label', search.placeholder);
    const client = select('customer-filter', [['', t('All customers', '所有客户')], ...clients.map(c => [c.id, c.name])],
      ctx.customerId || (clients.some(c => c.id === ctx.view.customer) ? ctx.view.customer : ''));
    client.setAttribute('aria-label', t('Filter by customer', '按客户筛选'));
    client.disabled = Boolean(ctx.customerId);
    const state = select('status-filter', [['', t('All statuses', '所有状态')], ['enabled', t('Enabled', '已启用')], ['disabled', t('Disabled', '已停用')]], ctx.view.status || '');
    state.setAttribute('aria-label', t('Filter by availability', '按可用状态筛选'));
    const results = el('div');
    const count = el('span', 'muted');
    count.setAttribute('role', 'status');
    function draw() {
      ctx.view.search = search.value;
      if (!ctx.customerId) ctx.view.customer = client.value;
      ctx.view.status = state.value;
      const term = search.value.trim().toLowerCase();
      const itemsShown = items.filter(c => (!client.value || c.customerId === client.value) &&
        (!state.value || c.enabled === (state.value === 'enabled')) &&
        [c.name, c.baseUrl, customer(ctx, c.customerId)].some(text => (text ?? '').toLowerCase().includes(term)));
      const rows = itemsShown.map(c => [
        btn(c.name, 'row-link', () => { ctx.view.detailId = c.id; detail(ctx, c); }),
        customer(ctx, c.customerId), c.baseUrl, method(ctx, c.authType), enabledBadge(ctx, c.enabled)
      ]);
      count.textContent = t(rows.length === 1 ? '1 connection' : rows.length + ' connections', rows.length + ' 个连接');
      results.replaceChildren(grid(t('Customer API connections', '客户 API 连接'), [t('Connection', '连接'), t('Customer', '客户'),
        t('Base URL', '基础 URL'), t('Authentication', '身份验证'), t('Availability', '可用状态')], rows,
        term || state.value || (client.value && !ctx.customerId) ? t('No connections match these filters.', '没有符合筛选条件的连接。')
          : t('No API connections have been added to this workspace.', '此工作区尚未添加 API 连接。')));
    }
    search.addEventListener('input', draw);
    client.addEventListener('change', draw);
    state.addEventListener('change', draw);
    host.append(el('section', 'panel stack', el('div', 'toolbar', search, client, state, count), results));
    if (!clients.length) host.prepend(el('div', 'panel toolbar', el('p', '', t('Add a customer before registering API connections.', '请先添加客户，再登记 API 连接。')),
      btn(t('Go to customers', '前往客户页面'), 'btn subtle', () => ctx.navigate('customers'))));
    draw();
  }

  window.AirpcConnections = {connections};
})();
