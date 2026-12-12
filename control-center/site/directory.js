/* Customer directory and operator-managed staff access. All writes use the workspace adapter. */
(() => {
  'use strict';

  function element(tag, className, ...children) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    for (const child of children.flat()) {
      if (child !== null && child !== undefined) node.append(child);
    }
    return node;
  }

  function button(label, className, handler) {
    const node = element('button', className, label);
    node.type = 'button';
    node.addEventListener('click', handler);
    return node;
  }

  function textInput(type, name, maxLength, value = '') {
    const node = element('input', 'input');
    node.type = type;
    node.name = name;
    node.maxLength = maxLength;
    node.value = value ?? '';
    node.required = true;
    if (type === 'password') node.autocomplete = 'new-password';
    return node;
  }

  function selectInput(name, options, selected = '') {
    const node = element('select', 'input');
    node.name = name;
    for (const [id, name] of options) {
      const option = element('option', '', name);
      option.value = String(id);
      node.append(option);
    }
    node.value = String(selected);
    return node;
  }

  function field(label, control, hint) {
    const wrapper = element('label', 'field', element('span', '', label), control);
    if (hint) wrapper.append(element('small', 'muted', hint));
    return wrapper;
  }

  function table(headings, rows, caption, empty) {
    const node = element('table', 'data-table');
    node.setAttribute('aria-label', caption);
    const headRow = element('tr');
    for (const title of headings) {
      const cell = element('th', '', title);
      cell.scope = 'col';
      headRow.append(cell);
    }
    const body = element('tbody');
    for (const cells of rows) {
      const row = element('tr');
      for (const value of cells) row.append(element('td', '', value));
      body.append(row);
    }
    if (!rows.length) {
      const cell = element('td', 'empty', empty);
      cell.colSpan = headings.length;
      body.append(element('tr', '', cell));
    }
    node.append(element('thead', '', headRow), body);
    return element('div', 'table-wrap', node);
  }

  function metrics(entries) {
    const list = element('dl', 'detail-grid');
    for (const [name, value] of entries) list.append(element('div', '', element('dt', 'muted', name), element('dd', '', value)));
    return list;
  }

  function sameId(a, b) {
    return a != null && b != null && String(a) === String(b);
  }

  function searchMatches(term, ...values) {
    const query = term.trim().toLocaleLowerCase();
    return !query || values.some(value => String(value ?? '').toLocaleLowerCase().includes(query));
  }

  function scope(rows, customerId, selector = item => item.customerId) {
    return customerId ? rows.filter(item => sameId(selector(item), customerId)) : rows;
  }

  function customerName(ctx, id) {
    return ctx.data.customers.find(customer => sameId(customer.id, id))?.name ||
      ctx.t('Customer unavailable', '找不到客户');
  }

  function accessState(member) {
    if (!member.username) return 'unregistered';
    return member.enabled ? 'enabled' : 'disabled';
  }

  function badge(ctx, member) {
    const state = accessState(member);
    if (state === 'unregistered') return element('span', 'badge neutral', ctx.t('No login', '无登录账号'));
    return element('span', 'badge ' + (member.enabled ? 'good' : 'neutral'),
      member.enabled ? ctx.t('Enabled', '已启用') : ctx.t('Disabled', '已停用'));
  }

  function requireOperator(ctx) {
    if (ctx.identity?.role === 'operator') return true;
    ctx.page(ctx.t('Operator access required', '仅运营管理员可访问'),
      ctx.t('Use the navigation to return to your workspace.', '请使用导航返回您的工作区。'));
    return false;
  }

  function actionDialog(ctx, title, submitLabel, build, success, destructive = false) {
    ctx.dialog(title, (body, close) => {
      const form = element('form', 'stack');
      const fields = element('div', 'form-grid');
      const feedback = element('p', 'feedback');
      feedback.setAttribute('role', 'alert');
      feedback.hidden = true;
      const cancel = button(ctx.t('Cancel', '取消'), 'btn subtle', () => close());
      const submit = element('button', destructive ? 'btn danger' : 'btn primary', submitLabel);
      submit.type = 'submit';
      form.append(fields, feedback, element('div', 'form-actions', cancel, submit));
      body.append(form);
      const prepare = build(fields, form);
      form.addEventListener('submit', async event => {
        event.preventDefault();
        if (submit.disabled || !form.reportValidity()) return;
        feedback.hidden = true;
        submit.disabled = true;
        cancel.disabled = true;
        form.setAttribute('aria-busy', 'true');
        try {
          const [name, payload] = prepare();
          await ctx.act(name, payload);
          close();
          ctx.toast(success);
        } catch (err) {
          feedback.textContent = err?.message || ctx.t('Could not save this change. Try again.', '未能保存更改，请重试。');
          feedback.hidden = false;
        } finally {
          submit.disabled = false;
          cancel.disabled = false;
          form.removeAttribute('aria-busy');
        }
      });
    });
  }

  function namedValue(control, ctx) {
    const value = control.value.trim();
    if (!value) {
      control.focus();
      throw new Error(ctx.t('Enter a display name.', '请填写显示名称。'));
    }
    return value;
  }

  function editCustomer(ctx, customer) {
    const editing = Boolean(customer);
    actionDialog(ctx, editing ? ctx.t('Edit customer', '编辑客户') : ctx.t('Add customer', '添加客户'),
      editing ? ctx.t('Save changes', '保存更改') : ctx.t('Create customer', '创建客户'),
      fields => {
        const name = textInput('text', 'customer-name', 160, customer?.name);
        const key = textInput('text', 'customer-key', 64, customer?.key);
        key.autocapitalize = 'none';
        key.spellcheck = false;
        key.readOnly = editing;
        key.pattern = '[a-z0-9][a-z0-9_\\-]{0,63}';
        fields.append(field(ctx.t('Customer name', '客户名称'), name),
          field(ctx.t('Customer key', '客户标识'), key, editing
            ? ctx.t('This identifier stays with the workspace.', '此标识将始终关联到该工作区。')
            : ctx.t('Use lowercase letters, numbers, hyphens or underscores. Start with a letter or number.', '使用小写字母、数字、连字符或下划线，以字母或数字开头。')));
        return () => {
          const value = namedValue(name, ctx);
          if (editing) return ['updateCustomer', {id: customer.id, name: value}];
          const normalized = key.value.trim();
          if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(normalized))
            throw new Error(ctx.t('Enter a valid customer key.', '请填写有效的客户标识。'));
          if (ctx.data.customers.some(item => item.key?.toLowerCase() === normalized))
            throw new Error(ctx.t('That customer key is already in use.', '该客户标识已被使用。'));
          return ['createCustomer', {key: normalized, name: value}];
        };
      }, ctx.t('Customer saved.', '已保存客户。'));
  }

  function addPasswordFields(ctx, fields) {
    const password = textInput('password', 'new-password', 128);
    const confirmation = textInput('password', 'confirm-password', 128);
    password.minLength = confirmation.minLength = 15;
    fields.append(field(ctx.t('New password', '新密码'), password, ctx.t('Use 15–128 characters.', '请输入 15–128 个字符。')),
      field(ctx.t('Confirm new password', '确认新密码'), confirmation));
    return () => {
      if (password.value.length < 15 || password.value.length > 128 || password.value !== confirmation.value) {
        confirmation.focus();
        throw new Error(ctx.t('Enter the same 15–128 character password in both fields.', '请在两处输入相同的密码，长度须为 15–128 个字符。'));
      }
      return password.value;
    };
  }

  function addStaff(ctx, preferredCustomerId) {
    const choices = scope(ctx.data.customers, ctx.customerId, item => item.id);
    if (!choices.length) {
      ctx.toast(ctx.t('Add a customer before creating a staff account.', '创建员工账号前，请先添加客户。'));
      return;
    }
    const defaultId = choices.find(item => sameId(item.id, preferredCustomerId))?.id ?? (choices.length === 1 ? choices[0].id : '');
    actionDialog(ctx, ctx.t('Add staff member', '添加员工'), ctx.t('Create staff member', '创建员工资料'), fields => {
      const name = textInput('text', 'display-name', 160);
      const username = textInput('text', 'username', 128);
      username.autocapitalize = 'none';
      username.autocomplete = 'off';
      username.spellcheck = false;
      const customer = selectInput('customer', [['', ctx.t('Choose a customer', '选择客户')], ...choices.map(c => [c.id, c.name])], defaultId);
      customer.required = true;
      fields.append(field(ctx.t('Full name', '姓名'), name), field(ctx.t('Username', '用户名'), username,
        ctx.t('Use letters, numbers or . _ @ + -', '可使用英文字母、数字或 . _ @ + -')),
        field(ctx.t('Customer workspace', '客户工作区'), customer,
          ctx.t('This member will only have access to the selected customer.', '此员工仅可访问所选客户的工作区。')));
      const readPassword = addPasswordFields(ctx, fields);
      return () => {
        const displayName = namedValue(name, ctx);
        const normalized = username.value.trim().toLowerCase();
        if (!/^[a-z0-9._@+\-]{1,128}$/.test(normalized)) {
          username.focus();
          throw new Error(ctx.t('Enter a valid username.', '请填写有效的用户名。'));
        }
        if (ctx.data.staff.some(item => item.username?.toLowerCase() === normalized) ||
            ctx.identity.username?.toLowerCase() === normalized) {
          username.focus();
          throw new Error(ctx.t('That username is already in use.', '该用户名已被使用。'));
        }
        return ['createStaff', {customerId: customer.value, displayName, username: normalized, password: readPassword()}];
      };
    }, ctx.t('Staff member created.', '已创建员工账号。'));
  }

  function changeStaffState(ctx, staff) {
    const enabled = !staff.enabled;
    const title = enabled ? ctx.t('Enable staff access', '启用员工权限') : ctx.t('Disable staff access', '停用员工权限');
    actionDialog(ctx, title, enabled ? ctx.t('Enable access', '启用权限') : ctx.t('Disable access', '停用权限'), fields => {
      fields.append(element('p', '', enabled
        ? ctx.t('Restore workspace access for this member?', '要恢复此员工的工作区权限吗？')
        : ctx.t('Remove workspace access for this member?', '要停用此员工的工作区权限吗？')),
        metrics([[ctx.t('Staff member', '员工'), staff.displayName], [ctx.t('Customer', '客户'), customerName(ctx, staff.customerId)]]));
      return () => ['setStaffEnabled', {id: staff.id, enabled}];
    }, ctx.t('Staff access updated.', '已更新员工权限。'), !enabled);
  }

  function resetPassword(ctx, staff) {
    actionDialog(ctx, ctx.t('Reset staff password', '重置员工密码'), ctx.t('Confirm reset', '确认重置'), fields => {
      fields.append(metrics([[ctx.t('Username', '用户名'), staff.username], [ctx.t('Customer', '客户'), customerName(ctx, staff.customerId)]]));
      const readPassword = addPasswordFields(ctx, fields);
      return () => ['resetStaffPassword', {id: staff.id, password: readPassword()}];
    }, ctx.t('Staff password reset.', '员工密码已重置。'));
  }

  function searchControl(ctx, title, value) {
    const node = element('input', 'input search');
    node.type = 'search';
    node.placeholder = title;
    node.setAttribute('aria-label', title);
    node.value = value || '';
    return node;
  }

  function backToList(ctx, label, render) {
    return button('← ' + label, 'btn subtle', () => {
      delete ctx.view.detailId;
      render(ctx);
    });
  }

  function viewRecord(ctx, item, render) {
    ctx.view.detailId = item.id;
    render(ctx);
  }

  function customerDetail(ctx, customer) {
    const t = ctx.t;
    const members = ctx.data.staff.filter(staff => sameId(customer.id, staff.customerId));
    const pipelines = ctx.data.pipelines.filter(pipeline => sameId(customer.id, pipeline.customerId));
    const action = button(t('Edit customer', '编辑客户'), 'btn primary', () => editCustomer(ctx, customer));
    const host = ctx.page(customer.name, t('Customer workspace', '客户工作区'), action);
    const memberRows = members.map(member => [member.displayName, member.username || '—', badge(ctx, member)]);
    const pipelineRows = pipelines.map(pipeline => [
      pipeline.name, pipeline.approved ? t('Approved for staff', '已批准员工运行') : t('Operator only', '仅运营管理员')
    ]);
    host.append(backToList(ctx, t('All customers', '所有客户'), customers),
      element('section', 'panel stack', element('h2', '', t('Workspace details', '工作区详情')),
        metrics([[t('Customer key', '客户标识'), customer.key], [t('Staff members', '员工人数'), String(members.length)],
          [t('Pipelines', '数据管道'), String(pipelines.length)]])),
      element('section', 'panel stack',
        element('div', 'toolbar', element('h2', '', t('Staff in this workspace', '工作区员工')),
          button(t('Add staff member', '添加员工'), 'btn subtle', () => addStaff(ctx, customer.id))),
        table([t('Staff member', '员工'), t('Username', '用户名'), t('Access', '权限')], memberRows,
          t('Staff in this workspace', '工作区员工'), t('No staff assigned to this customer yet.', '此客户尚未分配员工。'))),
      element('section', 'panel stack', element('h2', '', t('Workspace pipelines', '工作区数据管道')),
        table([t('Pipeline', '数据管道'), t('Staff approval', '员工运行权限')], pipelineRows,
          t('Workspace pipelines', '工作区数据管道'), t('No pipelines assigned to this customer yet.', '此客户尚未分配数据管道。'))));
  }

  function customers(ctx) {
    if (!requireOperator(ctx)) return;
    const t = ctx.t;
    const items = scope(ctx.data.customers, ctx.customerId, item => item.id);
    const detail = items.find(item => sameId(item.id, ctx.view.detailId));
    if (detail) { customerDetail(ctx, detail); return; }
    delete ctx.view.detailId;
    const title = t('Customers', '客户');
    const host = ctx.page(title, t('Manage customer workspaces and their assigned staff and pipelines.', '管理客户工作区及其员工和数据管道。'),
      button(t('Add customer', '添加客户'), 'btn primary', () => editCustomer(ctx)));
    const search = searchControl(ctx, t('Search customer name or key', '搜索客户名称或标识'), ctx.view.search);
    const results = element('div');
    const count = element('span', 'muted');
    count.setAttribute('role', 'status');
    function draw() {
      const shown = items.filter(item => searchMatches(search.value, item.name, item.key));
      ctx.view.search = search.value;
      const rows = shown.map(item => [
        button(item.name, 'row-link', () => viewRecord(ctx, item, customers)), item.key,
        String(ctx.data.staff.filter(staff => sameId(staff.customerId, item.id)).length),
        String(ctx.data.pipelines.filter(pipeline => sameId(pipeline.customerId, item.id)).length)
      ]);
      count.textContent = t(shown.length === 1 ? '1 workspace' : shown.length + ' workspaces', shown.length + ' 个工作区');
      results.replaceChildren(table([t('Customer name', '客户名称'), t('Customer key', '客户标识'),
        t('Staff members', '员工人数'), t('Pipelines', '数据管道')], rows, title, search.value.trim()
        ? t('No customers match that search.', '没有匹配的客户。') : t('Add your first customer to open a workspace.', '添加首个客户以创建工作区。')));
    }
    search.addEventListener('input', draw);
    host.append(element('section', 'panel stack', element('div', 'toolbar', search, count), results));
    draw();
  }

  function staffDetail(ctx, member) {
    const t = ctx.t;
    const host = ctx.page(member.displayName, t('Staff details', '员工详情'));
    host.append(backToList(ctx, t('All staff', '所有员工'), staff),
      element('section', 'panel stack', element('h2', '', t('Workspace membership', '工作区成员信息')),
        metrics([[t('Full name', '姓名'), member.displayName], [t('Username', '用户名'), member.username || '—'],
          [t('Customer workspace', '客户工作区'), customerName(ctx, member.customerId)],
          [t('Account access', '账号权限'), badge(ctx, member)]])));
    if (!member.username) return;
    const stateAction = member.enabled ? t('Disable access', '停用权限') : t('Enable access', '启用权限');
    host.append(element('section', 'panel stack', element('h2', '', t('Account actions', '账号管理')),
        element('div', 'form-actions',
          button(t('Reset password', '重置密码'), 'btn subtle', () => resetPassword(ctx, member)),
          button(stateAction, member.enabled ? 'btn danger' : 'btn primary', () => changeStaffState(ctx, member)))));
  }

  function staff(ctx) {
    if (!requireOperator(ctx)) return;
    const t = ctx.t;
    const items = scope(ctx.data.staff, ctx.customerId);
    const detail = items.find(item => sameId(item.id, ctx.view.detailId));
    if (detail) { staffDetail(ctx, detail); return; }
    delete ctx.view.detailId;
    const title = t('Staff access', '员工权限');
    const choices = scope(ctx.data.customers, ctx.customerId, item => item.id);
    const add = button(t('Add staff member', '添加员工'), 'btn primary', () => addStaff(ctx, ctx.customerId || ctx.view.customerFilter));
    const host = ctx.page(title, t('Manage individual sign-ins and workspace membership.', '管理员工独立账号及其工作区成员资格。'), add);
    const search = searchControl(ctx, t('Search staff name or username', '搜索姓名或用户名'), ctx.view.search);
    const choice = choices.some(c => sameId(c.id, ctx.view.customerFilter)) ? ctx.view.customerFilter : '';
    const byCustomer = selectInput('customer-filter', [['', t('All customers', '所有客户')], ...choices.map(c => [c.id, c.name])], ctx.customerId || choice);
    byCustomer.setAttribute('aria-label', t('Filter by customer', '按客户筛选'));
    byCustomer.disabled = Boolean(ctx.customerId);
    const byStatus = selectInput('status-filter', [
      ['', t('All access states', '所有权限状态')], ['enabled', t('Enabled', '已启用')],
      ['disabled', t('Disabled', '已停用')], ['unregistered', t('No login', '无登录账号')]
    ], ctx.view.statusFilter || '');
    byStatus.setAttribute('aria-label', t('Filter by access state', '按权限状态筛选'));
    const results = element('div');
    const count = element('span', 'muted');
    count.setAttribute('role', 'status');
    function draw() {
      ctx.view.search = search.value;
      if (!ctx.customerId) ctx.view.customerFilter = byCustomer.value;
      ctx.view.statusFilter = byStatus.value;
      const shown = items.filter(item => searchMatches(search.value, item.displayName, item.username) &&
        (!byCustomer.value || sameId(byCustomer.value, item.customerId)) &&
        (!byStatus.value || accessState(item) === byStatus.value));
      const rows = shown.map(item => [
        button(item.displayName, 'row-link', () => viewRecord(ctx, item, staff)), item.username || '—',
        customerName(ctx, item.customerId), badge(ctx, item)
      ]);
      count.textContent = t(shown.length === 1 ? '1 staff member' : shown.length + ' staff members', shown.length + ' 名员工');
      const filtered = search.value.trim() || (!ctx.customerId && byCustomer.value) || byStatus.value;
      results.replaceChildren(table([t('Staff member', '员工'), t('Username', '用户名'), t('Customer', '客户'), t('Access', '权限')], rows, title,
        filtered ? t('No staff match these filters.', '没有符合筛选条件的员工。')
          : t('No staff members in this workspace.', '此工作区尚无员工。')));
    }
    search.addEventListener('input', draw);
    byCustomer.addEventListener('change', draw);
    byStatus.addEventListener('change', draw);
    host.append(element('section', 'panel stack', element('div', 'toolbar', search, byCustomer, byStatus, count), results));
    if (!choices.length) {
      add.disabled = true;
      host.prepend(element('div', 'panel toolbar', element('p', '', t('Staff must belong to a customer workspace.', '员工须归属于一个客户工作区。')),
        button(t('Go to customers', '前往客户页面'), 'btn subtle', () => ctx.navigate('customers'))));
    }
    draw();
  }

  window.AirpcDirectory = {customers, staff};
})();
