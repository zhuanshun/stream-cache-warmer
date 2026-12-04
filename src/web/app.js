import { Revision, LatestRequest } from './query-state.js';
import { inspectImport, MAX_IMPORT_BYTES } from './import-policy.js';

const $ = id => document.getElementById(id);
const names = { pending: '待处理', discovering: '解析中', downloading: '下载中', completed: '已完成', failed: '失败', deferred: '稍后重试' };
const NEW_GROUP = '__new__';
let state, items = [], selected = new Set(), page = 1, status = 'all', search = '', group = 'all', total = 0;
let perPage = [20, 50, 100, 200].includes(Number(localStorage.getItem('scwPageSize'))) ? Number(localStorage.getItem('scwPageSize')) : 50;
let authenticated = false, operation, editingGroup, toastTimer, groupSignature = '', renderedQuery = '', connectionFailed = false, authRevision = 0;
const requests = new LatestRequest(), selectionRevision = new Revision();
const cnTime = value => new Date(value).toLocaleTimeString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function bytes(value, speed = false) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']; let i = 0, n = Math.max(0, Number(value) || 0);
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return { value: n >= 100 || i === 0 ? String(Math.round(n)) : n.toFixed(n >= 10 ? 1 : 2), unit: units[i] + (speed ? '/s' : '') };
}
function byteText(value, speed = false) { const result = bytes(value, speed); return result.value + ' ' + result.unit; }
function metric(id, value, speed = false) { const result = bytes(value, speed); $(id).replaceChildren(document.createTextNode(result.value + ' '), el('small', '', result.unit)); }
function toast(message, error = false) {
  clearTimeout(toastTimer); $('toast').textContent = message; $('toast').className = 'toast' + (error ? ' error' : ''); $('toast').hidden = false;
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, error ? 7000 : 4500);
}
function showLogin() {
  requests.cancel();
  authenticated = false; $('app').hidden = true; $('login-view').hidden = false;
  document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close());
}
async function api(route, body) {
  const authTicket = authRevision;
  const response = await fetch(route, { method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  let result;
  try { result = await response.json(); } catch { throw new Error('服务返回异常，请查看运行日志'); }
  if (!response.ok) {
    if (response.status === 401 && route !== '/api/login' && authTicket === authRevision) showLogin();
    throw new Error(result.error || '操作失败');
  }
  return result;
}
function query() { return new URLSearchParams({ page, perPage, status, search, group }); }
function scopeChanged() {
  page = 1; selected.clear(); selectionRevision.invalidate(); selectionChanged(); refreshNew().catch(reportError);
}
function refreshNew() {
  requests.invalidate();
  $('table-scroll').classList.add('loading');
  $('select-page').disabled = true;
  return refresh();
}
function reportError(error) { toast(error.message, true); }
function groupName(id = group) {
  if (id === 'all') return '全部任务';
  if (id === 'ungrouped' || !id) return '未分组';
  return state?.groups?.find(item => item.id === id)?.name || '任务分组';
}
function selectionChanged() {
  $('selected-count').textContent = selected.size.toLocaleString();
  $('selection-bar').hidden = selected.size === 0;
  $('select-filtered').textContent = '选择当前筛选的全部 ' + total.toLocaleString() + ' 项';
  $('select-filtered').hidden = selected.size >= total;
  $('select-page').checked = items.length > 0 && items.every(item => selected.has(item.url));
  $('select-page').indeterminate = !items.every(item => selected.has(item.url)) && items.some(item => selected.has(item.url));
  document.querySelectorAll('.row-select').forEach(input => { input.checked = selected.has(input.dataset.url); });
}
function groupOptions(select, value, allowNew = false, filter = false) {
  select.replaceChildren();
  const option = (id, title) => { const node = el('option', '', title); node.value = id; select.append(node); };
  if (filter) option('all', '全部任务 · ' + (state.totalTasks || 0).toLocaleString());
  option(filter ? 'ungrouped' : '', '未分组' + (filter ? ' · ' + (state.ungrouped || 0).toLocaleString() : ''));
  for (const item of state.groups || []) option(item.id, item.name + (filter ? ' · ' + item.count.toLocaleString() : ''));
  if (allowNew) option(NEW_GROUP, '＋ 新建分组…');
  select.value = value;
}
function setGroup(id) {
  group = id; $('group-search').value = ''; groupSignature = ''; scopeChanged();
}
function renderGroups() {
  const signature = JSON.stringify([state.groups, state.totalTasks, state.ungrouped, group, $('group-search').value]);
  if (signature === groupSignature) return;
  groupSignature = signature;
  groupOptions($('group-filter'), group, false, true);
  const nav = $('group-navigation'); nav.replaceChildren();
  const keyword = $('group-search').value.toLowerCase().trim();
  const rows = [{ id: 'all', name: '全部任务', count: state.totalTasks || 0 }, { id: 'ungrouped', name: '未分组', count: state.ungrouped || 0 }, ...(state.groups || [])];
  for (const item of rows) {
    if (keyword && !item.name.toLowerCase().includes(keyword)) continue;
    const row = el('div', 'group-nav-row' + (group === item.id ? ' active' : ''));
    const button = el('button', 'group-link'); button.title = item.name;
    button.append(el('span', 'folder-icon', item.id === 'all' ? '▦' : '▱'), el('span', 'group-link-name', item.name), el('span', 'group-count', item.count.toLocaleString()));
    button.addEventListener('click', () => setGroup(item.id)); row.append(button);
    if (!['all', 'ungrouped'].includes(item.id)) {
      const manage = el('button', 'group-more', '⋯'); manage.title = '管理分组 ' + item.name; manage.setAttribute('aria-label', '管理分组 ' + item.name);
      manage.addEventListener('click', () => openGroup(item.id)); row.append(manage);
    }
    nav.append(row);
  }
}
function renderState() {
  const stats = state.stats;
  $('stat-total').textContent = stats.total.toLocaleString(); $('stat-completed').textContent = stats.completed.toLocaleString();
  $('task-count').textContent = stats.total.toLocaleString(); $('group-title').textContent = groupName();
  $('group-scope').textContent = group === 'all' ? '共 ' + state.totalTasks.toLocaleString() + ' 项任务' : '当前分组 ' + stats.total.toLocaleString() + ' 项任务';
  $('manage-group').hidden = ['all', 'ungrouped'].includes(group);
  $('completed-ratio').textContent = (stats.total ? Math.round(stats.completed / stats.total * 100) : 0) + '%';
  metric('stat-speed', state.metrics.speed, true); metric('stat-disk', state.disk.free);
  $('speed-limit').textContent = (state.settings.maxBytesPerSecond ? '总限速 ' + byteText(state.settings.maxBytesPerSecond, true) : '不限速') + ' · ' + (state.settings.taskConcurrency ?? 4) + ' 任务 / ' + state.settings.concurrency + ' 请求';
  $('queue-state').textContent = state.running ? state.active ? '正在预热 ' + (state.activity?.tasks ?? 1) + ' 项 · 请求 ' + (state.activity?.requests ?? '—') + '/' + state.settings.concurrency : '等待新增任务' : '全部队列已暂停';
  $('toggle-queue').textContent = state.running ? 'Ⅱ 暂停队列' : '▷ 开始队列';
  $('toggle-queue').title = '控制全部分组的下载队列';
  $('disk-progress').value = state.disk.total ? Math.round((1 - state.disk.free / state.disk.total) * 100) : 0;
  $('disk-used').textContent = '已用 ' + $('disk-progress').value + '%';
  $('cleanup-description').textContent = state.settings.deleteAfterDownload ? '成功文件自动清理\n下载记录持续保留' : '磁盘达到水位时清理\n下载记录持续保留';
  document.querySelectorAll('[data-count]').forEach(node => { node.textContent = stats[node.dataset.count] || 0; });
  $('source-error').hidden = !state.sourceError; $('source-error').textContent = state.sourceError;
  $('last-sync').textContent = '更新于 ' + cnTime(Date.now());
  renderGroups();
  if ($('logs-dialog').open) renderLogs();
}
function renderRows() {
  const scroll = $('table-scroll'), oldTop = scroll.scrollTop, oldLeft = scroll.scrollLeft;
  const key = query().toString(), sameQuery = key === renderedQuery;
  renderedQuery = key;
  const body = $('task-rows'); body.replaceChildren();
  for (const item of items) {
    const row = el('tr'), checkbox = el('td', 'checkbox-cell'), check = el('input', 'row-select');
    check.type = 'checkbox'; check.dataset.url = item.url; check.setAttribute('aria-label', '选择 ' + item.label);
    check.addEventListener('change', () => { selectionRevision.invalidate(); check.checked ? selected.add(item.url) : selected.delete(item.url); selectionChanged(); });
    checkbox.append(check); row.append(checkbox);
    const identity = el('td'), block = el('div', 'task-identity'), text = el('div');
    block.append(el('span', 'task-file-icon', '▶'));
    const label = el('span', 'task-name', item.label), url = el('span', 'task-url', item.url);
    label.title = item.label; url.title = item.url; text.append(label, url); block.append(text); identity.append(block); row.append(identity);
    const groupCell = el('td'), groupTag = el('button', 'group-tag', item.groupName || '未分组');
    groupTag.title = item.groupName || '未分组'; groupTag.addEventListener('click', () => setGroup(item.groupId || 'ungrouped')); groupCell.append(groupTag); row.append(groupCell);
    const statusCell = el('td'), badge = el('span', 'badge ' + item.status, names[item.status] || '待处理');
    badge.title = item.error || (item.retryAt ? '将在冷却期结束后重试' : ''); statusCell.append(badge); row.append(statusCell);
    const progressCell = el('td', 'row-progress'), heading = el('div', 'progress-heading'), progress = el('progress');
    heading.append(el('span', '', (item.completed || 0) + ' / ' + (item.total || '—')), el('span', '', item.progress + '%'));
    progress.max = 100; progress.value = item.progress; progress.setAttribute('aria-label', '下载进度 ' + item.progress + '%'); progressCell.append(heading, progress); row.append(progressCell);
    row.append(el('td', 'numeric-cell', byteText(item.bytes)), el('td', 'time-cell', item.updatedAt ? cnTime(item.updatedAt) : '—'));
    const actionsCell = el('td'), actions = el('div', 'row-actions'), retry = el('button', 'icon-button', '↻'), remove = el('button', 'icon-button remove', '×');
    retry.title = '重新下载'; retry.setAttribute('aria-label', '重新下载 ' + item.label); remove.title = '移除任务'; remove.setAttribute('aria-label', '移除 ' + item.label);
    retry.addEventListener('click', () => confirmAction('redownload', [item.url])); remove.addEventListener('click', () => confirmAction('remove', [item.url]));
    actions.append(retry, remove); actionsCell.append(actions); row.append(actionsCell); body.append(row);
  }
  scroll.classList.toggle('is-empty', items.length === 0);
  $('empty-state').hidden = items.length !== 0;
  const filteredEmpty = state.stats.total > 0;
  $('empty-state').querySelector('h3').textContent = filteredEmpty ? '没有匹配的任务' : group === 'all' ? '从第一批内容开始' : '这个分组还没有任务';
  $('empty-state').querySelector('p').textContent = filteredEmpty ? '调整搜索条件或状态筛选，即可查看其他任务。' : '拖入 URL 文本文件或粘贴链接，导入时即可设置分组和 CDN 域名。';
  $('empty-import').textContent = filteredEmpty ? '清除筛选条件' : '＋ 导入任务';
  const start = total ? (page - 1) * perPage + 1 : 0, end = total ? start + items.length - 1 : 0, pages = Math.max(1, Math.ceil(total / perPage));
  $('page-summary').textContent = '共 ' + total.toLocaleString() + ' 项' + (total ? ' · ' + start + '–' + end : '');
  $('page-label').textContent = page + ' / ' + pages; $('page-size').value = String(perPage);
  $('previous-page').disabled = $('first-page').disabled = page <= 1;
  $('next-page').disabled = $('last-page').disabled = page >= pages;
  $('jump-number').max = String(pages);
  if (document.activeElement !== $('jump-number')) $('jump-number').value = String(page);
  selectionChanged();
  scroll.classList.remove('loading'); $('select-page').disabled = false;
  scroll.scrollTop = sameQuery ? oldTop : 0; scroll.scrollLeft = sameQuery ? oldLeft : 0;
}
async function refresh() {
  return requests.run(async () => {
    const key = query().toString(), scope = group;
    const result = await Promise.all([api('/api/state?group=' + encodeURIComponent(scope)), api('/api/tasks?' + key)]);
    return { result, key };
  }, ({ result, key }) => {
    if (key !== query().toString()) { requests.invalidate(); return; }
    state = result[0];
    if (!['all', 'ungrouped'].includes(group) && !state.groups.some(item => item.id === group)) {
      group = 'all'; page = 1; selected.clear(); selectionRevision.invalidate(); requests.invalidate(); return;
    }
    const pages = Math.max(1, Math.ceil(result[1].total / perPage));
    if (page > pages) { page = pages; requests.invalidate(); return; }
    items = result[1].items; total = result[1].total;
    authenticated = true; connectionFailed = false; $('login-view').hidden = true; $('app').hidden = false;
    document.querySelector('.connection').classList.remove('offline');
    document.querySelector('.connection').replaceChildren(el('i'), document.createTextNode('服务已连接'));
    renderState(); renderRows();
  });
}
function updateGroupField(prefix) {
  const creating = $(prefix + '-group').value === NEW_GROUP;
  $(prefix + '-new-group-field').hidden = !creating;
  $(prefix + '-group-name').required = creating;
}
function countLines() {
  const info = inspectImport($('import-text').value);
  $('import-line-count').textContent = info.error || (info.count ? '已识别 ' + info.count.toLocaleString() + ' 行 URL · ' + byteText(info.bytes) : '等待导入 URL');
  $('import-line-count').classList.toggle('danger-text', Boolean(info.error));
  if (!$('import-domain-from').value && info.first) {
    try { $('import-domain-from').value = new URL(info.first).host; } catch {}
  }
}
function openImport() {
  groupOptions($('import-group'), ['all', 'ungrouped'].includes(group) ? NEW_GROUP : group, true);
  $('import-group-name').value = '导入批次 ' + new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  updateGroupField('import'); $('import-dialog').showModal(); $('import-text').focus();
}
async function readFile(file) {
  if (!file) return;
  if (file.size > MAX_IMPORT_BYTES) throw new Error('文件不能超过 10 MiB，请分批导入');
  $('import-text').value = await file.text(); $('drop-zone').querySelector('strong').textContent = file.name + ' · 已读取'; countLines();
}
function openDomains() {
  if (!selected.size) { toast('请先在列表勾选任务；勾选本页后，可继续选择全部筛选结果'); return; }
  $('domain-selection-count').textContent = selected.size.toLocaleString(); $('domain-from').value = new URL([...selected][0]).host;
  $('domain-to').value = ''; $('domain-segments').checked = true; $('domains-dialog').showModal(); $('domain-to').focus();
}
function openGroup(id = null) {
  editingGroup = id ? state.groups.find(item => item.id === id) : null;
  if (id && !editingGroup) { toast('分组已被移除，请刷新列表', true); return; }
  $('group-dialog-title').textContent = editingGroup ? '管理分组' : '新建分组';
  $('group-name').value = editingGroup?.name || ''; $('delete-group').hidden = !editingGroup;
  $('group-detail').textContent = editingGroup ? '包含 ' + editingGroup.count.toLocaleString() + ' 项任务。重命名不影响下载和历史。' : '按来源、日期或用途分组，后续可整组换域名和批量操作。';
  $('group-dialog').showModal(); $('group-name').focus();
}
function openMove() {
  if (!selected.size) return;
  $('move-count').textContent = selected.size.toLocaleString(); groupOptions($('move-group'), '', true); $('move-group-name').value = ''; updateGroupField('move'); $('move-dialog').showModal();
}
function confirmAction(type, urls) {
  operation = { type, urls };
  $('delete-group-options').hidden = true;
  $('confirm-title').textContent = type === 'redownload' ? '重新下载所选任务？' : '从列表移除所选任务？';
  $('confirm-description').textContent = type === 'redownload'
    ? '将重新请求选中的 ' + urls.length.toLocaleString() + ' 项任务及其分片。下载完成后仍按当前设置清理文件。'
    : '将移除选中的 ' + urls.length.toLocaleString() + ' 项任务。成功记录仍会保留，之后重新导入不会自动重复下载。';
  $('confirm-action').textContent = type === 'redownload' ? '确认重新下载' : '确认移除任务';
  $('confirm-dialog').showModal();
}
function openSettings() {
  if (!state) return;
  const s = state.settings;
  $('setting-speed').value = s.maxBytesPerSecond / 1048576;
  $('setting-task-concurrency').value = s.taskConcurrency ?? 4;
  $('setting-concurrency').value = s.concurrency; $('setting-delete').checked = s.deleteAfterDownload;
  $('setting-min-free').value = s.disk.minFreeBytes / 1073741824; $('setting-max-cache').value = s.disk.maxCacheBytes / 1073741824;
  $('setting-high').value = s.disk.highWaterPercent; $('setting-low').value = s.disk.lowWaterPercent; $('settings-dialog').showModal();
}
function renderLogs() {
  $('logs-content').textContent = state.logs.length
    ? state.logs.map(item => cnTime(item.time) + '  ' + item.level.toUpperCase() + '  ' + item.event + (item.url ? '  ' + item.url : '') + (item.message ? '  ' + item.message : '')).join('\n')
    : '暂时没有运行日志。导入任务并开始队列后，日志将在这里显示。';
}
async function submit(form, action) {
  const button = form.querySelector('button[type=submit]'); button.disabled = true;
  try { await action(); } catch (error) { reportError(error); } finally { button.disabled = false; }
}
function on(id, event, handler) { $(id).addEventListener(event, handler); }
function clearStatus() { status = 'all'; document.querySelectorAll('.tab').forEach(node => node.classList.toggle('active', node.dataset.status === 'all')); }

on('login-form', 'submit', async event => {
  event.preventDefault(); $('login-error').textContent = ''; const button = event.target.querySelector('button'); button.disabled = true;
  try { await api('/api/login', { password: $('password').value }); authRevision++; $('password').value = ''; await refreshNew(); }
  catch (error) { $('login-error').textContent = error.message; } finally { button.disabled = false; }
});
on('logout', 'click', async () => { try { await api('/api/logout', {}); authRevision++; selected.clear(); selectionRevision.invalidate(); showLogin(); } catch (error) { reportError(error); } });
on('open-import', 'click', openImport);
on('empty-import', 'click', () => { if (state.stats.total > 0) { clearStatus(); search = ''; $('search').value = ''; scopeChanged(); } else openImport(); });
on('open-domains', 'click', openDomains);
on('batch-domains', 'click', openDomains);
on('nav-tasks', 'click', () => { group = 'all'; search = ''; $('search').value = ''; clearStatus(); scopeChanged(); });
on('nav-settings', 'click', openSettings);
on('mobile-settings', 'click', openSettings);
on('nav-logs', 'click', () => { renderLogs(); $('logs-dialog').showModal(); });
on('mobile-logs', 'click', () => { renderLogs(); $('logs-dialog').showModal(); });
on('new-group', 'click', () => openGroup());
on('new-group-inline', 'click', () => openGroup());
on('manage-group', 'click', () => openGroup(group));
on('group-filter', 'change', event => setGroup(event.target.value));
on('group-search', 'input', renderGroups);
on('import-group', 'change', () => updateGroupField('import'));
on('move-group', 'change', () => updateGroupField('move'));
on('batch-move', 'click', openMove);
on('import-change-domain', 'change', event => {
  $('import-domain-fields').hidden = !event.target.checked;
  $('import-domain-from').required = $('import-domain-to').required = event.target.checked;
  countLines(); if (event.target.checked) $('import-domain-to').focus();
});
document.querySelectorAll('.close-dialog').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()));
document.querySelectorAll('dialog').forEach(dialog => dialog.addEventListener('click', event => {
  if (event.target !== dialog) return;
  const rect = dialog.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
}));
on('import-text', 'input', countLines);
on('url-file', 'change', event => readFile(event.target.files[0]).catch(reportError));
on('drop-zone', 'dragover', event => { event.preventDefault(); $('drop-zone').classList.add('dragging'); });
on('drop-zone', 'dragleave', () => $('drop-zone').classList.remove('dragging'));
on('drop-zone', 'drop', event => { event.preventDefault(); $('drop-zone').classList.remove('dragging'); readFile(event.dataTransfer.files[0]).catch(reportError); });
on('import-form', 'submit', event => {
  event.preventDefault();
  submit(event.target, async () => {
    if (!$('import-text').value.trim()) throw new Error('请上传文件或粘贴 URL');
    const inspection = inspectImport($('import-text').value);
    if (inspection.error) throw new Error(inspection.error);
    const selectedGroup = $('import-group').value;
    const payload = { text: $('import-text').value, groupId: selectedGroup === NEW_GROUP ? null : selectedGroup, ...(selectedGroup === NEW_GROUP ? { newGroupName: $('import-group-name').value.trim() } : {}) };
    if ($('import-change-domain').checked) payload.domain = { from: $('import-domain-from').value.trim(), to: $('import-domain-to').value.trim(), includeSegments: $('import-domain-segments').checked };
    const result = await api('/api/import', payload);
    if (!result.added && result.invalidCount && !result.duplicates) throw new Error('未找到有效 URL，请检查第 ' + result.invalid[0].line + ' 行等无效地址');
    $('import-dialog').close(); $('import-text').value = ''; $('url-file').value = ''; $('drop-zone').querySelector('strong').textContent = '拖入 TXT 文件，或点击选择'; countLines();
    group = result.groupId || 'ungrouped'; clearStatus(); search = ''; $('search').value = ''; selected.clear(); selectionRevision.invalidate(); page = 1;
    toast('新增 ' + result.added + ' 项，重复 ' + result.duplicates + ' 项' + (result.changed ? '，已换域名 ' + result.changed + ' 项' : '') + (result.invalidCount ? '，忽略 ' + result.invalidCount + ' 个无效行' : ''));
    await refreshNew();
  });
});
on('toggle-queue', 'click', async () => {
  $('toggle-queue').disabled = true;
  try { const result = await api('/api/queue', { running: !state.running }); toast(result.running ? '全部队列已启动' : '全部队列已暂停，下载进度已保留'); await refreshNew(); }
  catch (error) { reportError(error); } finally { $('toggle-queue').disabled = false; }
});
on('select-page', 'change', event => { selectionRevision.invalidate(); for (const item of items) event.target.checked ? selected.add(item.url) : selected.delete(item.url); selectionChanged(); });
on('select-filtered', 'click', async () => {
  const ticket = selectionRevision.invalidate();
  const capturedQuery = query().toString();
  $('select-filtered').disabled = true;
  try {
    const result = await api('/api/task-urls?' + capturedQuery);
    selectionRevision.apply(ticket, () => { selected = new Set(result.urls); selectionChanged(); toast('已选择当前筛选的全部 ' + selected.size.toLocaleString() + ' 项，可跨页批量操作'); });
  }
  catch (error) { reportError(error); } finally { $('select-filtered').disabled = false; }
});
on('clear-selection', 'click', () => { selectionRevision.invalidate(); selected.clear(); selectionChanged(); });
on('batch-redownload', 'click', () => confirmAction('redownload', [...selected]));
on('batch-remove', 'click', () => confirmAction('remove', [...selected]));
on('confirm-form', 'submit', event => {
  event.preventDefault();
  submit(event.target, async () => {
    if (operation.type === 'delete-group') {
      const result = await api('/api/groups/delete', { id: operation.id, removeTasks: $('delete-group-tasks').checked });
      if (group === operation.id) group = 'all';
      toast(result.removed ? '分组及 ' + result.removed + ' 项任务已移除，下载历史仍保留' : '分组已删除，原任务已归入未分组');
    } else {
      await api('/api/' + operation.type, { urls: operation.urls });
      toast(operation.type === 'redownload' ? '所选任务已加入重新下载队列' : '任务已移除，原有下载记录已保留');
    }
    $('confirm-dialog').close(); selected.clear(); selectionRevision.invalidate(); page = 1; await refreshNew();
  });
});
on('domains-form', 'submit', event => {
  event.preventDefault();
  submit(event.target, async () => {
    const result = await api('/api/domains', { urls: [...selected], from: $('domain-from').value.trim(), to: $('domain-to').value.trim(), includeSegments: $('domain-segments').checked });
    $('domains-dialog').close(); selected.clear(); selectionRevision.invalidate(); page = 1; toast('已为 ' + result.changed.toLocaleString() + ' 项任务更换域名，原有分组已保留'); await refreshNew();
  });
});
on('group-form', 'submit', event => {
  event.preventDefault();
  submit(event.target, async () => {
    const result = await api(editingGroup ? '/api/groups/rename' : '/api/groups/create', { ...(editingGroup ? { id: editingGroup.id } : {}), name: $('group-name').value.trim() });
    $('group-dialog').close(); group = result.id; page = 1; selected.clear(); selectionRevision.invalidate(); toast(editingGroup ? '分组名称已更新' : '分组已创建，可导入或移入任务'); await refreshNew();
  });
});
on('delete-group', 'click', () => {
  if (!editingGroup) return;
  operation = { type: 'delete-group', id: editingGroup.id };
  $('group-dialog').close(); $('confirm-title').textContent = '删除分组“' + editingGroup.name + '”？';
  $('confirm-description').textContent = '此分组包含 ' + editingGroup.count.toLocaleString() + ' 项任务。默认只删除分组，任务归入未分组；也可同时从列表中移除组内任务。';
  $('delete-group-options').hidden = false; $('delete-group-tasks').checked = false; $('confirm-action').textContent = '确认删除分组'; $('confirm-dialog').showModal();
});
on('move-form', 'submit', event => {
  event.preventDefault();
  submit(event.target, async () => {
    const target = $('move-group').value;
    await api('/api/groups/move', { urls: [...selected], groupId: target === NEW_GROUP ? null : target, ...(target === NEW_GROUP ? { newGroupName: $('move-group-name').value.trim() } : {}) });
    $('move-dialog').close(); selected.clear(); selectionRevision.invalidate(); page = 1; toast('所选任务已移动到目标分组'); await refreshNew();
  });
});
on('settings-form', 'submit', event => {
  event.preventDefault();
  submit(event.target, async () => {
    await api('/api/settings', { maxBytesPerSecond: Math.round(Number($('setting-speed').value) * 1048576), taskConcurrency: Number($('setting-task-concurrency').value), concurrency: Number($('setting-concurrency').value), deleteAfterDownload: $('setting-delete').checked,
      disk: { minFreeBytes: Math.round(Number($('setting-min-free').value) * 1073741824), maxCacheBytes: Math.round(Number($('setting-max-cache').value) * 1073741824), highWaterPercent: Number($('setting-high').value), lowWaterPercent: Number($('setting-low').value) } });
    $('settings-dialog').close(); toast('设置已保存并生效'); await refreshNew();
  });
});
on('status-tabs', 'click', event => {
  const tab = event.target.closest('[data-status]'); if (!tab) return;
  status = tab.dataset.status; document.querySelectorAll('.tab').forEach(node => node.classList.toggle('active', node === tab)); scopeChanged();
});
let searchTimer;
on('search', 'input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => { search = $('search').value; scopeChanged(); }, 250); });
on('page-size', 'change', event => { perPage = Number(event.target.value); localStorage.setItem('scwPageSize', String(perPage)); page = 1; refreshNew().catch(reportError); });
on('first-page', 'click', () => { page = 1; refreshNew().catch(reportError); });
on('previous-page', 'click', () => { page--; refreshNew().catch(reportError); });
on('next-page', 'click', () => { page++; refreshNew().catch(reportError); });
on('last-page', 'click', () => { page = Math.max(1, Math.ceil(total / perPage)); refreshNew().catch(reportError); });
on('page-jump', 'submit', event => { event.preventDefault(); page = Math.min(Math.max(1, Math.floor(Number($('jump-number').value) || 1)), Math.max(1, Math.ceil(total / perPage))); refreshNew().catch(reportError); });
on('export-urls', 'click', async () => {
  try {
    const result = await api('/api/task-urls?' + query()), blob = new Blob([result.urls.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' });
    const link = el('a'); link.href = URL.createObjectURL(blob); link.download = 'stream-cache-warmer-urls.txt'; link.click(); setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  } catch (error) { reportError(error); }
});
refresh().catch(() => {});
setInterval(() => {
  if (!authenticated || document.hidden) return;
  refresh().catch(error => {
    if (!authenticated) return;
    document.querySelector('.connection').classList.add('offline');
    document.querySelector('.connection').replaceChildren(el('i'), document.createTextNode('连接中断，正在重试'));
    if (!connectionFailed) toast(error.message, true);
    connectionFailed = true;
  });
}, 2000);
