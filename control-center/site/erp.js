/* ERP sync settings and logs belong to one authenticated pipeline. */
(() => {
  'use strict';
  const element = (tag, className, ...children) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    for (const item of children.flat()) if (item != null) node.append(item);
    return node;
  };
  function makeButton(label, handler, variant = 'subtle') {
    const b = element('button', 'btn ' + variant, label);
    b.type = 'button'; b.addEventListener('click', handler); return b;
  }
  const fields = [
    ['max_workers', 'Parallel ERP connections', 'ERP 并行连接数', 'number', 1, 26, 1],
    ['chunk_size', 'Save every N records', '每 N 条记录保存一次', 'number', 1, 2147483647, 1],
    ['pause_seconds', 'Pause before each request (s)', '请求前暂停（秒）', 'number', 0, 2147483647, 'any'],
    ['limit_wait_minutes', 'Wait on connection limit (min)', '达到连接上限时等待（分钟）', 'number', 0, 2147483647, 'any'],
    ['recheck_days', 'Re-check lines of last N days', '重新检查最近 N 天的明细', 'number', 0, 2147483647, 1],
    ['delete_guard_pct', 'Delete guard (%)', '删除保护阈值（%）', 'number', 0, 100, 'any'],
    ['history_start', 'History start', '历史起始日期', 'text'],
    ['storage_account', 'Storage account', '存储账户', 'text'],
    ['container', 'Container', '容器', 'text'],
    ['base_path', 'Folder', '文件夹', 'text'],
    ['keychain_service', 'Keychain service', '钥匙串服务名', 'text'],
    ['api_host', 'API host', 'API 主机', 'text'],
    ['api_region', 'API region', 'API 区域', 'text'],
    ['api_service', 'API service', 'API 服务名', 'text']
  ];
  const validName = value => /^[a-z0-9_][a-z0-9_.$-]{0,127}$/i.test(value) &&
    !['all','__proto__','constructor','prototype'].includes(value.toLowerCase());
  const validKind = value => /^[a-z0-9][a-z0-9 _.-]{0,63}$/i.test(value);
  const isRecord = value => !!value && typeof value === 'object' && !Array.isArray(value);
  const fold = value => String(value).toLowerCase();
  function validDate(value, relative) {
    if (value === '' || (relative && value === 'yesterday')) return true;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const stamp = new Date(value + 'T00:00:00Z');
    return Number.isFinite(+stamp) && stamp.toISOString().slice(0,10) === value;
  }
  function api(ctx, id, suffix, controller, payload) {
    const options = {cache:'no-store', mode:'same-origin', credentials:'same-origin', redirect:'error',
      referrerPolicy:'same-origin', signal:controller.signal, headers:{Accept:'application/json'}};
    if (payload !== undefined) {
      options.method = 'POST'; options.headers['Content-Type'] = 'application/json'; options.body = JSON.stringify(payload);
    }
    return fetch('/api/workspace/pipelines/' + encodeURIComponent(id) + suffix, options).then(async response => {
      const data = response.status === 204 ? null : await response.json().catch(() => null);
      if (!response.ok) {
        if (response.status === 401) ctx.expireSession?.();
        const message = typeof data?.error === 'string' ? data.error :
          ctx.t('The pipeline service could not complete the request.', '管道服务未能完成请求。');
        const ex = new Error(message); ex.status = response.status; throw ex;
      }
      if (!isRecord(data) && response.status !== 204) throw new Error(ctx.t('Unexpected response from the pipeline service.', '管道服务返回了无效的数据。'));
      return data;
    });
  }
  function open(ctx, pipe) {
    if (ctx.identity.role !== 'operator') return;
    const t=ctx.t;
    ctx.dialog(t('ERP sync', 'ERP 同步') + ' · ' + pipe.name, (body, close) => {
      const box=body.closest('dialog'), shutdown=new AbortController();
      box.classList.add('erp-dialog');
      const settingsRoot=element('div','erp-settings');
      const logSection=element('section','erp-section erp-log-section'), log=element('pre','erp-log');
      log.setAttribute('role','log'); log.setAttribute('aria-live','polite'); log.setAttribute('aria-label',t('Pipeline log','管道日志')); log.tabIndex=0;
      const logInfo=element('small','muted'), refreshLog=makeButton(t('Refresh log','刷新日志'),()=>void readLog());
      logSection.append(element('div','erp-bar',element('h3','',t('Log','日志')),refreshLog),log,logInfo);
      body.append(settingsRoot,logSection,window.AirpcJobs.historyFor(ctx,pipe));
      let active=true, timer, cursor=0, logBusy=false, isRunning=false, runner=false, dirty=false, saving=false, dispatching=false;
      let updateControls=()=>{};
      box.addEventListener('close',()=>{active=false; clearTimeout(timer); shutdown.abort();},{once:true});
      const mayClose = () => !saving && (!dirty || window.confirm(t('Discard your unsaved pipeline settings?', '放弃尚未保存的管道设置？')));
      box.addEventListener('cancel',event=>{if (!mayClose()) event.preventDefault();});
      box.querySelector('.ws-dialog-head button')?.addEventListener('click',event=>{
        if(!mayClose()){event.preventDefault(); event.stopImmediatePropagation();}
      },true);
      function whenOpen(){return active && body.isConnected && !shutdown.signal.aborted;}
      async function readLog() {
        if(logBusy || !whenOpen())return;
        logBusy=true; refreshLog.disabled=true; clearTimeout(timer);
        try{
          const d=await api(ctx,pipe.id,'/log?from='+cursor,shutdown);
          if(!whenOpen())return;
          if(!Array.isArray(d.lines) || d.lines.some(row=>typeof row!=='string') || !Number.isSafeInteger(d.next) || d.next<cursor ||
            ((d.lines.length || d.hasMore) && d.next===cursor)) throw new Error(t('Invalid log response.', '无效的日志响应。'));
          const atEnd=log.scrollHeight-log.scrollTop-log.clientHeight<22;
          if(d.lines.length){log.append(document.createTextNode(d.lines.join(''))); if(atEnd)log.scrollTop=log.scrollHeight;}
          cursor=d.next; isRunning=d.running===true;
          logInfo.textContent=log.textContent ? '' : t('No log entries recorded.','尚无日志记录。');
          if(d.hasMore || (isRunning && d.runnerConnected===true)) timer=setTimeout(readLog,d.hasMore?30:1000);
          updateControls();
        }catch(err){if(whenOpen())logInfo.textContent=err.message||t('Could not load the log.', '无法加载日志。');}
        finally{logBusy=false;refreshLog.disabled=false;}
      }
      async function load(){
        dirty=false; updateControls=()=>{};settingsRoot.replaceChildren(element('p','muted',t('Loading pipeline settings…','正在加载管道设置…')));
        try{
          const data=await api(ctx,pipe.id,'/config',shutdown);
          if(!whenOpen())return;
          if(!isRecord(data.settings)||!isRecord(data.modules)||(data.version!==null&&typeof data.version!=='string'))
            throw new Error(t('Incomplete settings response.', '管道设置响应不完整。'));
          runner=data.runnerConnected===true; build(data);
        }catch(err){
          if(whenOpen())settingsRoot.replaceChildren(element('p','feedback error',err.message),makeButton(t('Retry','重试'),()=>void load()));
        }
      }
      function build(data){
        let version=data.version;
        const s=data.settings, catalog=new Map(Object.entries(data.modules));
        const choices=new Set(String(s.modules??'').split(',').map(x=>fold(x.trim())).filter(Boolean));
        const selected=new Set([...catalog.keys()].filter(name=>choices.has('all')||choices.has(fold(name))));
        const form=element('form','erp-form'); form.autocomplete='off';
        const group=element('fieldset','erp-fields');group.setAttribute('aria-label',t('ERP pipeline settings','ERP 管道设置'));
        const inputs={};
        function control(key,definition='text') {
          const n=element('input','input');n.name=key;n.type=definition;
          if(definition==='checkbox')n.checked=s[key]===true;else n.value=s[key]??'';
          inputs[key]=n;return n;
        }
        function field(label,control,hint){
          return element('label','field',element('span','',label),control,hint?element('small','muted',hint):null);
        }
        const mode=element('select','input');mode.name='mode';mode.required=true;inputs.mode=mode;
        for(const [value,label] of [['',t('Choose a mode','请选择模式')],['check',t('Check access (writes a tiny test file)','检查访问权限（写入一个小测试文件）')],['sync',t('Sync data','同步数据')]]){
          const option=element('option','',label);option.value=value;mode.append(option);
        }
        mode.value=s.mode??'';
        const filter=element('input','input');filter.type='search';filter.placeholder=t('Filter tables…','筛选表…');
        const list=element('div','erp-checklist'), count=element('span','muted'); count.setAttribute('role','status');
        const all=makeButton(t('Select all','全选'),()=>{for(const key of catalog.keys())selected.add(key);changed();paintTables();});
        const none=makeButton(t('Select none','清除选择'),()=>{selected.clear();changed();paintTables();});
        const tableTitle=element('h4','',t('Tables','数据表'));
        const noTables=t('No tables have been configured for this pipeline.','此管道尚未配置数据表。');
        function paintTables(){
          const term=fold(filter.value.trim());
          const sorted=[...catalog].sort(([an,ak],[bn,bk])=>Number(ak==='document')-Number(bk==='document')||an.localeCompare(bn));
          const rows=sorted.filter(([name])=>fold(name).includes(term)).map(([name,kind])=>{
            const c=element('input');c.type='checkbox';c.value=name;c.checked=selected.has(name);
            c.addEventListener('change',()=>{c.checked?selected.add(name):selected.delete(name);changed();tally();});
            return element('label','erp-check',c,element('span','',name),element('small','muted',kind));
          });
          list.replaceChildren(...(rows.length?rows:[element('p','erp-empty',catalog.size?t('No matching tables.','没有匹配的数据表。'):noTables)]));tally();
        }
        function tally(){
          count.textContent=t(selected.size+' of '+catalog.size+' selected','已选 '+selected.size+' / '+catalog.size+' 张表');
          all.disabled=selected.size===catalog.size;none.disabled=selected.size===0;
        }
        filter.addEventListener('input',paintTables);
        const editor=element('details','erp-catalog'),nameIn=element('input','input'),kindIn=element('input','input');
        nameIn.addEventListener('input',changed);kindIn.addEventListener('input',changed);
        nameIn.maxLength=128;kindIn.maxLength=64;const currentNames=element('select','input');const editMsg=element('p','muted');editMsg.setAttribute('role','status');
        const add=makeButton(t('Add table','添加表'),()=>{
          const n=nameIn.value.trim(),k=kindIn.value.trim();
          if(!validName(n)||!validKind(k)){editMsg.textContent=t('Enter a valid table name and category.','请填写有效的表名和类别。');return;}
          if([...catalog.keys()].some(x=>fold(x)===fold(n))||catalog.size>=1500){editMsg.textContent=t('The table already exists or the catalogue limit has been reached.','该表已存在，或已达到目录上限。');return;}
          catalog.set(n,k);nameIn.value='';kindIn.value='';editMsg.textContent='';changed();paintTables();paintEditor();
        });
        const remove=makeButton(t('Remove from catalogue','从目录移除'),()=>{
          const n=currentNames.value;if(!catalog.has(n))return;
          catalog.delete(n);selected.delete(n);editMsg.textContent='';changed();paintTables();paintEditor();
        });
        function paintEditor(){
          currentNames.replaceChildren();for(const n of [...catalog.keys()].sort()){const opt=element('option','',n);opt.value=n;currentNames.append(opt);}
          remove.disabled=currentNames.disabled=!catalog.size;
        }
        editor.append(element('summary','',t('Edit table catalogue','编辑表目录')),
          element('div','erp-grid',field(t('Table name','表名'),nameIn),field(t('Category','类别'),kindIn,t('Use the category supplied by the ERP.','填写 ERP 提供的类别。'))),
          add,element('div','erp-bar',field(t('Registered table','已登记的表'),currentNames),remove),editMsg);
        const what=element('section','erp-section',element('h3','',t('What','同步内容')),field(t('Mode','模式'),mode),
          tableTitle,field(t('Filter tables','筛选数据表'),filter),element('div','erp-bar',count,element('div','erp-buttons',all,none)),list,editor);
        const from=control('date_from'),to=control('date_to');from.placeholder='YYYY-MM-DD';to.placeholder='YYYY-MM-DD';
        const period=element('section','erp-section',element('h3','',t('Period','时间范围')),
          element('div','erp-grid',field(t('From','从'),from,t('YYYY-MM-DD, yesterday, or blank for full history.','日期、yesterday，或留空以选择全部历史。')),
            field(t('To','至'),to,t('Blank uses the From date.','留空时使用起始日期。'))),
          element('label','erp-check',control('full_refresh','checkbox'),t('Re-fetch everything in the period, even if unchanged','重新获取期间的所有记录，包括未更改的数据')));
        const advanced=element('details','erp-advanced',element('summary','',t('Advanced','高级设置')));
        const grid=element('div','erp-grid');
        const hints={
          max_workers:t('26 connections in total, shared with ERP staff.','ERP 共 26 个连接，与员工共享。'),
          limit_wait_minutes:t('0 stops immediately.','0 表示立即停止。'),
          recheck_days:t('One ERP call per order.','每个订单调用 ERP 一次。'),
          keychain_service:t('A credential reference on the runner.','执行机上的凭据引用名称。'),
          api_host:t('Hostname or HTTPS base URL.','主机名或 HTTPS 地址。')
        };
        for(const [key,en,zh,type,min,max,step] of fields){
          const n=control(key,type);if(type==='number'){n.min=String(min);if(max!=null)n.max=String(max);n.step=String(step);}
          if(key==='history_start')n.placeholder='YYYY-MM-DD';
          grid.append(field(t(en,zh),n,hints[key]));
        }
        advanced.append(grid);group.append(what,period,advanced);
        const info=element('p','muted'),err=element('p','feedback error'); info.setAttribute('role','status');err.setAttribute('role','alert');err.hidden=true;
        if(version===null)info.textContent=t('No configuration has been saved yet.','尚未保存此管道的配置。');
        const save=element('button','btn primary',t('Save settings','保存设置'));save.type='submit';
        const reload=makeButton(t('Reload saved settings','重新加载已保存设置'),()=>{if(mayClose())void load();});reload.hidden=true;
        const pendingKey=JSON.stringify(['erp',ctx.identity.username,pipe.customerId,pipe.id]);
        function bodySettings(){
          const settings={mode:mode.value,modules:catalog.size && selected.size===catalog.size?'ALL':[...selected].sort().join(','),
            date_from:from.value.trim(),date_to:to.value.trim(),full_refresh:inputs.full_refresh.checked};
          for(const [key,,,type] of fields){const v=inputs[key].value.trim();if(v!=='')settings[key]=type==='number'?Number(v):v;}
          return settings;
        }
        function checkDates(){
          for(const key of ['date_from','date_to','history_start']){
            const n=inputs[key];n.setCustomValidity(validDate(n.value.trim(),key!=='history_start')?'':t('Enter a valid date.','请输入有效的日期。'));
          }
          if(validDate(from.value.trim(),false)&&validDate(to.value.trim(),false)&&from.value.trim()&&to.value.trim()&&from.value.trim()>to.value.trim())
            to.setCustomValidity(t('The end date must be on or after the start date.','结束日期须为开始日期当日或之后。'));
        }
        const run=makeButton(t('Run','运行'),async()=>{
          if(!runner||isRunning||saving||dirty||dispatching||!pipe.approved||pipe.connectionEnabled===false)return;
          if(mode.value==='sync'&&!selected.size){notify(t('Pick at least one table to sync.','请选择至少一张数据表。'));return;}
          const prompt=mode.value==='sync'?t('Sync '+selected.size+' table(s) from '+(from.value.trim()||'full history')+'?','确认同步 '+selected.size+' 张表，从 '+(from.value.trim()||'全部历史')+' 开始？'):
            t('Run the access check and write a small test file?','运行访问检查并写入测试文件？');
          if(!window.confirm(prompt))return;
          dispatching=true;updateControls();err.hidden=true;
          try{
            if(!ctx.pendingRuns.has(pendingKey))ctx.pendingRuns.set(pendingKey,crypto.randomUUID());
            await ctx.act('startRun',{id:pipe.id,requestId:ctx.pendingRuns.get(pendingKey)});
            ctx.pendingRuns.delete(pendingKey);if(whenOpen()){info.textContent=t('Run request accepted.','运行请求已接受。');await readLog();}
          }catch(ex){if(whenOpen()) notify(ex.message);}finally{dispatching=false;if(whenOpen())updateControls();}
        });
        const stop=makeButton(t('Stop','停止'),async()=>{
          if(!runner||!isRunning||dispatching||!window.confirm(t('Request to stop the current run?', '请求停止当前运行？')))return;
          dispatching=true;updateControls();err.hidden=true;
          try{await api(ctx,pipe.id,'/stop',shutdown,{});if(whenOpen()){info.textContent=t('Stop request accepted.','停止请求已接受。');await readLog();}}
          catch(ex){if(whenOpen())notify(ex.message);}finally{dispatching=false;if(whenOpen())updateControls();}
        });
        const runnerInfo=element('p','muted',!runner?t('Connect the Windows runner to enable Run and Stop.','连接 Windows 执行机后方可运行或停止任务。'):
          !pipe.approved?t('Approve this pipeline to enable runs.','批准此管道后方可运行。'):pipe.connectionEnabled===false?t('The API connection is disabled.','API 连接已停用。'):'');
        function notify(message){err.hidden=false;err.textContent=message||t('The request could not be completed.','未能完成请求。');}
        function changed(){dirty=true;info.textContent=t('Unsaved changes','更改尚未保存');updateControls();}
        updateControls=()=>{save.disabled=!dirty||saving;run.disabled=!runner||isRunning||dirty||saving||dispatching||!pipe.approved||pipe.connectionEnabled===false||version===null;
          stop.disabled=!runner||!isRunning||dispatching;};
        for(const n of Object.values(inputs)) n.addEventListener(n.type==='checkbox'||n.tagName==='SELECT'?'change':'input',()=>{n.setCustomValidity('');changed();});
        form.append(group,info,err,reload,element('div','form-actions',save,run,stop),runnerInfo);
        form.addEventListener('submit',async event=>{
          event.preventDefault();if(saving||!dirty)return;
          if(nameIn.value.trim()||kindIn.value.trim()){editor.open=true;notify(t('Add the pending table to the catalogue or clear both fields.','请添加待保存的数据表或清空两个目录输入框。'));return;}
          checkDates();
          const invalid=Object.values(inputs).find(n=>!n.validity.valid);
          if(invalid){if(advanced.contains(invalid))advanced.open=true;invalid.reportValidity();return;}
          saving=true;group.disabled=true;updateControls();err.hidden=true;reload.hidden=true;
          try{
            const saved=await api(ctx,pipe.id,'/config',shutdown,{settings:bodySettings(),modules:Object.fromEntries(catalog),version});
            if(!whenOpen())return;
            if(typeof saved?.version!=='string')throw new Error(t('Save could not be confirmed. Reload the saved settings.','无法确认保存结果。请重新加载设置。'));
            version=saved.version; dirty=false;info.textContent=t('Settings saved to the database.','设置已保存至数据库。');
          }catch(ex){if(whenOpen()){notify(ex.message);reload.hidden=false;}}
          finally{saving=false;group.disabled=false;if(whenOpen())updateControls();}
        });
        form.noValidate=true;settingsRoot.replaceChildren(form);paintTables();paintEditor();updateControls();
      }
      void load();void readLog();
    });
  }
  window.AirpcErp={open};
})();
