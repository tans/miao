const $ = id => document.getElementById(id);
const keyPrefix = 'miao.guest.v1.';
const sections = { '/': 'publish', '/works': 'works', '/settings': 'settings', '/agent': 'agent', '/report': 'report' };
const labels = { staged:'未发布', publishing:'发布中', published: '在线', offline: '已下架', deleting: '清理中', blocked: '已隔离', deleted: '已删除' };
const docType = /\.(?:html?|md|markdown)$/i;
const pictureType = /\.(?:png|jpe?g|gif|webp|avif|ico)$/i;
const supported = /\.(?:html?|md|markdown|css|m?js|json|csv|txt|woff2?)$/i;
const privateName = /(?:^|\/)(?:\.env(?:\.([^/]+))?$|id_(?:rsa|ed25519|ecdsa|dsa)$)|\.(?:pem|key|p12|pfx|miao-key)$/i;
const ignored = /(?:^|\/)(?:\.git|node_modules|\.ds_store|thumbs\.db|desktop\.ini|__macosx)(?:\/|$)/i;
const bytes = value => value < 1024 ? value + ' B' : (value / 1024 ** (value < 1024 ** 2 ? 1 : 2)).toFixed(1) + (value < 1024 ** 2 ? ' KiB' : ' MiB');
let space = null;
let currentEmail = null, credentialEpoch = 0, tokenActive = false;
let rows = [];
let title = '';
let excluded = 0;
let draft;
let result;
let uploadRequest;
let busy = false;
let availabilityCheck = 0;
let availabilityTimer;
let listsVersion = 0;
let workTab = 'guest';
let lists = { mine: [], guest: [], bytes: 0, quota: 0 };
let confirmation;
const temporaryReceipts = new Map();

function message(text, target = $('notice')) {
  target.textContent = text || '';
  target.hidden = !text;
}

function apiError(response, data) {
  return Object.assign(new Error(data?.error?.message ?? '请求没有完成，请稍后重试'), {
    status: response.status, code: data?.error?.code, detail: data?.error
  });
}

async function api(path, { method = 'GET', body, token, key } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers['X-Guest-Token'] = token;
  if (key) headers['Idempotency-Key'] = key;
  const response = await fetch('/v1' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json().catch(() => null);
  if (!response.ok || data === null) throw apiError(response, data);
  return data;
}

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function button(text, action) {
  const element = node('button', text, 'btn btn-sm');
  element.type = 'button';
  element.addEventListener('click', action);
  return element;
}

function showSection(path, push = true) {
  const section = sections[path] ?? 'publish';
  if (push && location.pathname !== path) history.pushState(null, '', path);
  for (const id of Object.values(sections)) $(id).hidden = id !== section;
  document.querySelectorAll('nav [data-section]').forEach(link => {
    if (link.dataset.section === section) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  if (section === 'works') refreshLists();
  if (section === 'settings' && space && currentEmail) loadTokenInfo();
  if (section === 'report') $('report-form').elements.url.value = new URLSearchParams(location.search).get('url') ?? '';
}

document.querySelectorAll('[data-section]').forEach(link => link.addEventListener('click', event => {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  message('');
  $('session-menu').open = false;
  showSection(link.getAttribute('href'));
}));
addEventListener('popstate', () => showSection(location.pathname, false));
addEventListener('storage', event => {
  if ((!event.key || event.key.startsWith(keyPrefix)) && location.pathname === '/works') refreshLists();
});
function agentCommand() {
  const auth = currentEmail
    ? "  printf 'Authorization: Bearer %s\n' \"$MIAO_TOKEN\" | curl --fail-with-body --silent --show-error --header @- \"$@\""
    : '  curl --fail-with-body --silent --show-error "$@"';
  const lines = ['MIAO_URL=' + location.origin];
  if (currentEmail) lines.push(': "${MIAO_TOKEN:?请先通过私有环境设置 MIAO_TOKEN}"');
  lines.push('miao() {', auth, '}');
  lines.push(
    'payload=$(jq -n --arg data "$(base64 < index.html | tr -d \'\\n\')" ' +
      '\'{space:"' + (currentEmail ? 'mine' : 'guest') + '", entry:"index.html", files:[{path:"index.html",base64:$data}]}\')',
    'upload=$(miao --json "$payload" "$MIAO_URL/v1/uploads")',
    'work_id=$(printf "%s" "$upload" | jq -er .id)'
  );
  if (!currentEmail) lines.push(
    'guest_token=$(printf "%s" "$upload" | jq -er .guest_token)',
    'unset upload'
  );
  lines.push(
    'miao -H "Idempotency-Key: publish-$(date +%s)-$$" \\',
    ...(!currentEmail ? ['  -H "X-Guest-Token: $guest_token" \\'] : []),
    '  --json \'{"path":"spring-demo"}\' "$MIAO_URL/v1/works/$work_id/publish" | jq -er .url'
  );
  if (currentEmail) lines.push('miao "$MIAO_URL/v1/me/works" | jq .');
  return lines.join('\n');
}

function agentPrompt() {
  const target = currentEmail
    ? '用 curl 将构建产物发布到我的 MIAO 个人空间 ' + space + '。从私有环境读取 MIAO_TOKEN。'
    : '用 curl 将构建产物发布为 MIAO 游客内容。私下保存返回的 guest_token，以便后续管理或领取。';
  return target + ' 请将需公开的文件逐个按相对路径和 Base64 内容加入 files，选择正确的 entry 和唯一内容路径。'
    + ' 发布后只返回公开链接。以下是单文件示例。\n\n' + agentCommand();
}

async function copyAgentPrompt(feedback) {
  const prompt = agentPrompt();
  try {
    await navigator.clipboard.writeText(prompt);
    message('已复制 Agent 提示词。', feedback);
  } catch {
    if (feedback.id === 'token-feedback') message('可在 Agent 接入页查看 curl 示例。', feedback);
    else message('请选中并复制下方的 curl 示例。', feedback);
  }
}
$('agent-copy').addEventListener('click', () => copyAgentPrompt($('notice')));
$('token-agent-copy').addEventListener('click', () => copyAgentPrompt($('token-feedback')));

function clearToken() {
  $('token-value').value = '';
  message('', $('token-feedback'));
  if ($('token-reveal').open) $('token-reveal').close();
}
function revealToken(token, existing = false) {
  $('token-value').value = token;
  $('token-intro').textContent = (existing ? '当前有效 Token。' : '已为你的个人空间生成新 Token。')
    + ' 请私下保存，通过私有环境提供 MIAO_TOKEN。';
  $('token-reveal').showModal();
}
$('token-done').addEventListener('click', clearToken);
$('token-reveal').addEventListener('cancel', clearToken);
$('token-reveal').addEventListener('close', () => {
  if (!$('token-reveal').open) clearToken();
});

function setSpace(value, email = null) {
  const changed = space !== value || currentEmail !== email;
  if (changed) {
    credentialEpoch++;
    workTab = value ? 'online' : 'guest';
    clearToken();
    tokenActive = false;
    $('token-status').textContent = '尚未检查';
    $('token-issue').textContent = '生成 Token';
    $('token-issue').disabled = false;
    $('token-revoke').disabled = true;
    $('token-view').disabled = true;
    $('session-menu').open = false;
    $('space-name').value = value ?? '';
    message('', $('rename-status'));
  }
  currentEmail = email;
  const signedIn = !!value && !!email;
  $('account-tools').hidden = !signedIn;
  $('settings-login').hidden = signedIn;
  $('rename-space').hidden = !signedIn;
  if (space !== value && draft?.space !== value && draft?.space !== 'guest') draft = undefined;
  if (space !== value && draft?.space === 'guest') draft = undefined;
  space = value;
  $('session').hidden = !!space;
  $('session-menu').hidden = !space;
  $('session-email').textContent = email ?? value ?? '';
  $('session-summary').title = email ?? value ?? '账号菜单';
  $('agent-token-tools').hidden = !signedIn;
  $('agent-context').textContent = signedIn
    ? '用个人 API Token 发布到 ' + value + '。请通过私有环境设置 MIAO_TOKEN。'
    : '使用 curl 发布游客内容。请私下保存游客凭证，以便管理和领取内容。';
  $('agent-command').textContent = agentCommand();
  showDraftControls();
  checkPath();
  if (changed && signedIn) initializeToken();
}

async function initializeToken() {
  const epoch = credentialEpoch;
  $('token-issue').disabled = true;
  try {
    const info = await api('/me/token', { method: 'POST', body: { expected_space: space, default: true } });
    if (epoch !== credentialEpoch) return;
    showTokenInfo(info);

  } catch (error) {
    if (epoch === credentialEpoch) $('token-status').textContent = error.message;
  } finally {
    if (epoch === credentialEpoch) $('token-issue').disabled = false;
  }
}

function showTokenInfo(info) {
  tokenActive=info.active;
  $('token-status').textContent=info.active?(info.recoverable?'已有有效 Token':'正在升级 Token，如失败可重新生成'):'还未生成 Token';
  $('token-view').disabled=!info.recoverable;
  $('token-issue').textContent=info.active?'重新生成':'生成 Token';
  $('token-revoke').disabled=!info.active;
}
async function loadTokenInfo() {
  if(!space||!currentEmail)return;
  const epoch=credentialEpoch;
  $('token-issue').disabled=true;$('token-revoke').disabled=true;
  try {const info=await api('/me/token');if(epoch===credentialEpoch)showTokenInfo(info);}
  catch(error){if(epoch===credentialEpoch)$('token-status').textContent=error.message;}
  finally{if(epoch===credentialEpoch)$('token-issue').disabled=false;}
}
$('token-view').addEventListener('click',async()=>{
  if(!space||!currentEmail)return;
  const epoch=credentialEpoch;const expected=space;
  $('token-view').disabled=true;
  try{const info=await api('/me/token/reveal',{method:'POST',body:{expected_space:expected}});if(epoch===credentialEpoch)revealToken(info.token,true);}
  catch(error){if(epoch===credentialEpoch)message(error.message);}
  finally{if(epoch===credentialEpoch)await loadTokenInfo();}
});
$('token-issue').addEventListener('click',async()=>{
  if(!space||!currentEmail)return;
  if(tokenActive&&!window.confirm('重新生成将立即停用旧 Token，继续吗？'))return;
  const epoch=credentialEpoch,expected=space;
  clearToken();$('token-issue').disabled=true;$('token-revoke').disabled=true;
  try{
    const info=await api('/me/token',{method:'POST',body:{expected_space:expected,replace:tokenActive}});
    if(epoch!==credentialEpoch)return;
    showTokenInfo(info);revealToken(info.token);
  }catch(error){if(epoch===credentialEpoch){message(error.message);await loadTokenInfo();}}
  finally{if(epoch===credentialEpoch)$('token-issue').disabled=false;}
});
$('token-revoke').addEventListener('click',async()=>{
  if(!space||!currentEmail||!window.confirm('撤销后使用该 Token 的 Agent 将不能继续访问当前空间，继续吗？'))return;
  const epoch=credentialEpoch,expected=space;clearToken();$('token-revoke').disabled=true;$('token-issue').disabled=true;
  try{const info=await api('/me/token',{method:'DELETE',body:{expected_space:expected}});if(epoch===credentialEpoch)showTokenInfo(info);}
  catch(error){if(epoch===credentialEpoch){message(error.message);await loadTokenInfo();}}
  finally{if(epoch===credentialEpoch)$('token-issue').disabled=false;}
});
$('token-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('token-value').value);
    message('已复制 Token，请私下保存。', $('token-feedback'));
  } catch {
    $('token-value').select();
    message('请手动复制选中的 Token。', $('token-feedback'));
  }
});
$('rename-space').addEventListener('submit', async event => {
  event.preventDefault();
  if (!space || !currentEmail) return;
  const submit = event.submitter;
  const field = $('space-name');
  const target = field.value;
  const epoch = credentialEpoch;
  submit.disabled = true;
  field.readOnly = true;
  message('', $('rename-status'));
  try {
    const info = await api('/me/space', { method: 'PATCH', body: { expected_space: space, space: target } });
    if (epoch !== credentialEpoch) return;
    setSpace(info.space, info.email);
    message('空间名已保存。', $('rename-status'));
    refreshLists();
  } catch (error) {
    if (epoch === credentialEpoch) message(error.message, $('rename-status'));
  } finally {
    submit.disabled = false;
    field.readOnly = false;
  }
});
function login() {
  if(document.body.dataset.oneauth!=='enabled'){message('尚未配置 OneAuth 登录。');return;}
  location.assign('/auth/oneauth/start?return_to='+encodeURIComponent(location.pathname));
}

$('session').addEventListener('click', login);
$('settings-login-btn').addEventListener('click', login);
$('works-login-btn').addEventListener('click', login);
document.addEventListener('click', event => {
  if (!$('session-menu').contains(event.target)) $('session-menu').open = false;
});
$('session-menu').addEventListener('keydown', event => {
  if (event.key === 'Escape' && $('session-menu').open) {
    $('session-menu').open = false;
    $('session-summary').focus();
  }
});
$('logout').addEventListener('click', async () => {
  try {
    await api('/session', { method: 'DELETE' });
    setSpace(null);
    listsVersion++; lists={mine:[],guest:[],bytes:0,quota:0};drawLists();
    if (location.pathname === '/works') refreshLists();
  } catch (error) { message(error.message); }
});
document.querySelectorAll('[data-close]').forEach(control => control.addEventListener('click', () => $(control.dataset.close).close()));
$('login-required').addEventListener('click', login);
$('claim-next').addEventListener('click', () => { workTab='guest';showSection('/works'); if (!space) login(); });

function receiptValid(receipt) {
  return /^w-[a-f0-9]{24}$/.test(receipt?.work_id ?? '') && /^miao_guest_[a-f0-9]{64}$/.test(receipt?.guest_token ?? '');
}

function saveReceipt(receipt) {
  try {
    const key = keyPrefix + receipt.work_id;
    const data = JSON.stringify(receipt);
    localStorage.setItem(key, data);
    return localStorage.getItem(key) === data;
  } catch { return false; }
}

function records() {
  const found = new Map(temporaryReceipts);
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(keyPrefix)) continue;
      try {
        const receipt = JSON.parse(localStorage.getItem(key));
        if (receiptValid(receipt) && key === keyPrefix + receipt.work_id) found.set(receipt.work_id, receipt);
      } catch { /* Ignore a malformed record. */ }
    }
  } catch { /* A browser can disable site storage. */ }
  return [...found.values()];
}

function forget(id) {
  temporaryReceipts.delete(id);
  try { localStorage.removeItem(keyPrefix + id); }
  catch { message('浏览器拒绝修改本机存储。可以在浏览器设置里清除该记录。'); }
}

function download(receipt) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(receipt, null, 2)], { type: 'application/json' }));
  const link = node('a');
  link.href = url;
  link.download = receipt.work_id + '.miao-key';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function suggest(value) {
  const slug = value.toLowerCase().replace(/\.[^.]+$/, '').replace(/[^a-z0-9-]+/g, '-').slice(0, 48).replace(/^-+|-+$/g, '');
  return slug.length >= 3 ? slug : 'miao-' + crypto.randomUUID().slice(0, 8);
}
const slugValue = () => $('slug').value.trim().toLowerCase();

function showSelection() {
  const active = rows.filter(row => row.include);
  const docs = active.filter(row => (docType.test(row.path) || (active.length === 1 && pictureType.test(row.path))) && row.file.size);
  const current = $('entry').value;
  const defaultEntry = ['index.html', 'index.htm', 'index.md', 'README.md'].find(name => docs.some(row => row.path === name));
  const target = docs.some(row => row.path === current) ? current : defaultEntry ?? (docs.length === 1 ? docs[0].path : '');
  const initial = node('option', '请选择入口');
  initial.value = '';
  $('entry').replaceChildren(initial, ...docs.map(row => {
    const item = node('option', row.path);
    item.value = row.path;
    return item;
  }));
  $('entry').value = target;
  const total = active.reduce((sum, row) => sum + row.file.size, 0);
  $('summary').textContent = title + ' · ' + active.length + ' 个文件 · ' + bytes(total);
  const errors = active.filter(row => row.issue).map(row => row.path + '：' + row.issue);
  if (active.length > 500 || total > 50 * 1024 ** 2) errors.push('每份内容最多 500 个文件和 50 MiB');
  if (!docs.length) errors.push('请添加 HTML 或 Markdown 入口，也可以单独发布一张图片');
  if (excluded) errors.push('已排除 ' + excluded + ' 个系统或依赖文件');
  $('file-issues').textContent = errors.join('。');
  $('submit').disabled = busy || !docs.length || active.some(row => row.issue) || active.length > 500 || total > 50 * 1024 ** 2;
}

function validateRows() {
  const paths = new Map();
  for (const row of rows) {
    row.issue = row.originalIssue;
    if (!row.include) continue;
    const normalized = row.path.normalize('NFC');
    if (paths.has(normalized)) {
      row.issue = '存在同名文件，目录关系可通过选择文件夹保留';
      paths.get(normalized).issue = row.issue;
    }
    paths.set(normalized, row);
  }
}

async function setFiles(items, name) {
  const previous = rows;
  draft = undefined;
  result = undefined;
  $('success').hidden = true;
  message('');
  title = name;
  excluded = items.filter(row => ignored.test(row.path)).length;
  rows = items.filter(row => !ignored.test(row.path)).map(row => ({ ...row, include: true }));
  const selection = rows;
  for (const row of rows) {
    if (privateName.test(row.path)) row.originalIssue = '请排除私钥或凭证文件';
    else if (!supported.test(row.path) && !pictureType.test(row.path)) row.originalIssue = '类型不受支持';
    else if (row.file.size > 20 * 1024 ** 2) row.originalIssue = '单文件超过 20 MiB';
    else if (/\.(?:json|txt|html?|md|markdown|m?js|csv)$/i.test(row.path)) {
      const sample = await row.file.slice(0, 65536).text();
      if (/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|\bmiao_(?:guest|account|operator)_[a-f0-9]{48,}\b/.test(sample)) row.originalIssue = '请移除敏感内容';
    }
    if (rows !== selection) return;
  }
  if (!rows.length) message('所选目录没有可发布的文件');
  $('file-list').replaceChildren(...rows.map(row => {
    const item = node('li');
    const label = node('label');
    const input = node('input', undefined, 'checkbox checkbox-sm');
    input.type = 'checkbox';
    input.checked = true;
    input.addEventListener('change', () => {
      row.include = input.checked;
      draft = undefined;
      validateRows();
      showSelection();
      showDraftControls();
    });
    label.append(input, node('span', row.path));
    item.append(label);
    return item;
  }));
  $('publication').hidden = false;
  $('entry').replaceChildren();
  if (previous !== rows) $('slug').value = suggest(name);
  validateRows();
  showSelection();
  showDraftControls();
  checkPath();
  $('entry').focus();
}

function picker(type) {
  const files = Array.from($(type).files);
  const relative = files[0]?.webkitRelativePath;
  if (files.length) setFiles(files.map(file => ({
    file, path: file.webkitRelativePath ? file.webkitRelativePath.split('/').slice(1).join('/') : file.name
  })), relative ? relative.split('/')[0] : files[0].name).catch(error => message(error.message));
  $(type).value = '';
}
for (const [type, trigger] of [['files', 'pick-files'], ['folder', 'pick-folder']]) {
  $(trigger).addEventListener('click', () => $(type).click());
  $(type).addEventListener('change', () => picker(type));
}

async function walk(entry, prefix, result) {
  const path = prefix + entry.name;
  if (ignored.test(path)) { excluded++; return; }
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    result.push({ file, path });
    return;
  }
  const reader = entry.createReader();
  for (;;) {
    const next = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!next.length) break;
    for (const child of next) await walk(child, path + '/', result);
  }
}

const drop = $('drop');
drop.addEventListener('dragover', event => { event.preventDefault(); drop.dataset.over = ''; });
drop.addEventListener('dragleave', () => delete drop.dataset.over);
drop.addEventListener('drop', async event => {
  event.preventDefault();
  delete drop.dataset.over;
  if (busy) return;
  const entries = Array.from(event.dataTransfer.items).map(item => item.webkitGetAsEntry?.()).filter(Boolean);
  const files = Array.from(event.dataTransfer.files);
  try {
    if (entries.length === 1 && entries[0].isDirectory) {
      const list = [];
      await walk(entries[0], '', list);
      await setFiles(list.map(row => ({ ...row, path: row.path.split('/').slice(1).join('/') })), entries[0].name);
    } else if (entries.length) {
      const list = [];
      for (const entry of entries) await walk(entry, '', list);
      if (list.length) await setFiles(list, entries[0].name);
    } else if (files.length) {
      await setFiles(files.map(file => ({ file, path: file.name })), files[0].name);
    }
  } catch (error) { message('无法读取拖入的文件，请使用文件选择器。' + error.message); }
});

function checkPath() {
  const tick = ++availabilityCheck;
  clearTimeout(availabilityTimer);
  const slug = slugValue();
  $('prefix').textContent = location.origin + '/' + (space ?? 'guest') + '/';
  if (!/^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/.test(slug)) {
    message('路径须包含 3–48 个字母、数字或中间连字符', $('availability'));
    return;
  }
  message('正在检查路径…', $('availability'));
  availabilityTimer = setTimeout(async () => {
    try {
      const data = await api('/paths/' + slug + '?space=' + (space ? 'mine' : 'guest'));
      if (tick === availabilityCheck) message(data.available ? '当前可用' : '路径已占用，可尝试 ' + data.suggested, $('availability'));
    } catch (error) {
      if (tick === availabilityCheck) message(error.message, $('availability'));
    }
  }, 250);
}

$('slug').addEventListener('input', checkPath);
$('slug').addEventListener('blur', () => { $('slug').value = slugValue(); });
$('entry').addEventListener('change', () => { draft = undefined; showDraftControls(); });
function showDraftControls() {
  $('backup-required').hidden = !draft?.receipt || draft.saved || draft.confirmed;
  $('confirm-backup').disabled = !draft?.downloaded;
}

function setBusy(value) {
  busy = value;
  for (const id of ['pick-files', 'pick-folder', 'slug', 'entry', 'session']) $(id).disabled = value;
  $('file-list').querySelectorAll('input').forEach(input => { input.disabled = value; });
  showSelection();
}

function base64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.readAsDataURL(file);
  });
}

function upload(body) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    uploadRequest = request;
    request.open('POST', '/v1/uploads');
    request.setRequestHeader('Content-Type', 'application/json');
    request.responseType = 'json';
    request.upload.onprogress = event => {
      if (event.lengthComputable) message('上传 ' + Math.round(event.loaded * 100 / event.total) + '%', $('progress'));
    };
    request.upload.onload = () => { $('cancel').hidden = true; message('正在检查文件…', $('progress')); };
    request.onload = () => {
      if (request.status >= 200 && request.status < 300 && request.response) resolve(request.response);
      else reject(apiError(request, request.response));
    };
    request.onerror = () => reject(new Error('上传连接中断，请重试'));
    request.onabort = () => reject(new Error('上传已取消，文件仍可重新提交'));
    $('cancel').hidden = false;
    request.send(JSON.stringify(body));
  }).finally(() => { uploadRequest = undefined; $('cancel').hidden = true; });
}

$('cancel').addEventListener('click', () => uploadRequest?.abort());
$('save-required').addEventListener('click', () => {
  if (!draft?.receipt) return;
  download(draft.receipt);
  draft.downloaded = true;
  showDraftControls();
});
$('confirm-backup').addEventListener('click', () => {
  if (!draft?.downloaded) return;
  draft.confirmed = true;
  temporaryReceipts.set(draft.id, draft.receipt);
  showDraftControls();
  $('publication').requestSubmit();
});

async function submit(event) {
  event.preventDefault();
  if (busy) return;
  if (draft?.receipt && !draft.saved && !draft.confirmed) { $('save-required').focus(); return; }
  const slug = slugValue();
  const entry = $('entry').value;
  if (!entry || !/^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/.test(slug)) {
    message('请确认内容入口和分享路径'); return;
  }
  $('slug').value = slug;
  setBusy(true);
  message('');
  try {
    if (!draft) {
      message('正在读取所选文件…', $('progress'));
      const files = [];
      for (const row of rows.filter(row => row.include)) files.push({ path: row.path, base64: await base64(row.file) });
      const staged = await upload({ space: space ? 'mine' : 'guest', expected_space: space ?? 'guest', entry, files, title, channel: 'web' });
      draft = { id: staged.id, space: staged.space };
      if (staged.guest_token) {
        draft.receipt = { work_id: staged.id, guest_token: staged.guest_token, guest_path: null, published_at: null };
        draft.saved = saveReceipt(draft.receipt);
        showDraftControls();
        if (!draft.saved) { $('save-required').focus(); return; }
      }
    }
    if (draft.slug !== slug) { draft.slug = slug; draft.key = crypto.randomUUID(); }
    const options = { token: draft.receipt?.guest_token };
    message('正在提交并检查分享链接…', $('progress'));
    let work;
    try {
      work = await api('/works/' + draft.id + '/publish', { ...options, method: 'POST', body: { path: slug }, key: draft.key });
    } catch (error) {
      if (error.status && error.status < 500) throw error;
      for (let attempt = 0; attempt < 5; attempt++) {
        work = await api('/works/' + draft.id, options).catch(() => null);
        if (work?.status !== 'publishing') break;
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      if (work?.status !== 'published') throw error;
    }
    if (draft.receipt) {
      draft.receipt.guest_path = work.path;
      draft.receipt.published_at = work.published_at;
      const saved = saveReceipt(draft.receipt);
      if (!saved) temporaryReceipts.set(draft.id, draft.receipt);
      draft.saved = saved;
    }
    result = { ...work, receipt: draft.receipt, saved: draft.saved };
    draft = undefined;
    $('share').href = work.url;
    $('share').textContent = work.url;
    $('backup').hidden = !result.receipt;
    $('claim-next').hidden = !result.receipt;
    $('receipt-state').textContent = !result.receipt ? '已发布到空间。' :
      result.saved ? '凭证已保存在本浏览器。登录后可以领取到个人空间。' : '请保留下载的凭证。登录后可导入并领取。';
    $('publication').hidden = true;
    $('success').hidden = false;
    $('copy').focus();
  } catch (error) {
    message([error.message, error.detail?.path, error.detail?.suggested && '可尝试 ' + error.detail.suggested].filter(Boolean).join(' · '));
    if (error.code === 'UPLOAD_EXPIRED') {
      if (draft?.receipt) forget(draft.id);
      draft = undefined;
    }
    if (error.code === 'LOGIN_REQUIRED') login();
  } finally {
    setBusy(false);
    message('', $('progress'));
    showDraftControls();
  }
}
$('publication').addEventListener('submit', submit);
$('copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(result.url); message('已复制公开链接'); }
  catch { message('请长按或选中分享链接后复制'); }
});
$('backup').addEventListener('click', () => { if (result?.receipt) download(result.receipt); });

async function refreshLists() {
  const version = ++listsVersion;
  try {
    const identity = await api('/session');
    if (version !== listsVersion) return;
    setSpace(identity.space,identity.email);
    const local = records();
    const mine = [];
    let response = { bytes: 0, quota: 0, next_offset: 0 };
    if (space) {
      do {
        response = await api('/me/works?include_staged=1&offset=' + response.next_offset);
        mine.push(...response.works);
      } while (response.next_offset !== null);
    }
    const guest = [];
    for (const receipt of local) {
      try {
        const work = await api('/works/' + receipt.work_id, { token: receipt.guest_token });
        if (work.path || work.status==='staged') guest.push({ ...work, receipt: { ...receipt, guest_path: work.path, published_at: work.published_at } });
      } catch (error) {
        if (error.status === 404 && mine.some(work => work.id === receipt.work_id)) forget(receipt.work_id);
        else if (![404, 410].includes(error.status)) throw error;
      }
    }
    if (version !== listsVersion) return;
    lists = { mine, guest, bytes: response.bytes, quota: response.quota };
    drawLists();
  } catch (error) { if (version === listsVersion) message(error.message); }
}

function confirmWork(action, work) {
  const actions = { publish: '发布', claim: '领取并发布', unpublish: '确认下架', delete: '确认删除', forget: '移除本机记录' };
  confirmation = { action, work, space };
  $('confirm-title').textContent = actions[action];
  $('claim-path').hidden = !['claim','publish'].includes(action);
  $('claim-slug').required = action === 'claim';
  $('claim-slug').value = work.path?.split('/').at(-1) ?? '';
  let context = (work.path ?? work.title ?? work.id) + ' · ' + work.files + ' 个文件 · ' + bytes(work.bytes);
  if (action === 'claim') context += '。原链接会跳转到 /' + space + '/ 下的新地址，访客将看到空间名 ' + space + '。';
  if (action === 'unpublish') context += '。公开地址和内容直链将失效。';
  if (action === 'delete') context += '。文件清理完成后释放空间。';
  if (action === 'forget') context += '。请先备份凭证，线上内容仍可访问。';
  $('confirm-context').textContent = context;
  $('confirm-submit').textContent = actions[action];
  $('dismiss-confirm').textContent = action === 'claim' ? '暂不领取' : '取消';
  message('', $('confirm-error'));
  $('confirm').showModal();
}

function card(work) {
  const item = node('li', undefined, 'card card-border work-row');
  const top = node('div',undefined,'work-heading');
  const heading = node('h3');
  const name = work.path ?? work.title ?? work.id;
  const online = work.status === 'published' && !!work.path;
  if(online){
    const link = node('a',name);link.href=work.url;link.target='_blank';link.rel='noopener noreferrer';heading.append(link);
  }else heading.textContent=name;
  const status = node('span',labels[work.status]??work.status,'badge badge-sm badge-soft '+(online?'badge-success':work.status==='blocked'?'badge-error':work.status==='deleting'?'badge-warning':'badge-ghost'));
  top.append(heading,status);
  const meta = node('p', undefined, 'work-meta muted');
  meta.append(node('span',bytes(work.bytes)),node('span',work.files+' 个文件'));
  if(work.published_at)meta.append(node('span',new Date(work.published_at).toLocaleString()));
  item.append(top,meta);
  if(work.previous_url){
    const old=node('p',undefined,'work-previous muted');old.append(node('span','原地址：'));
    if(online){const link=node('a',work.previous_url);link.href=work.previous_url;link.target='_blank';link.rel='noopener noreferrer';old.append(link);}
    else old.append(node('span',work.previous_url));item.append(old);
  }
  if(work.manifest?.length){
    const files=node('ul',undefined,'work-files');
    for(const file of work.manifest){
      const row=node('li');
      if(online){
        // Route via the share address so the server retains its content sandbox.
        const link=node('a',file.path);
        link.href=work.path+'/'+file.path.split('/').map(encodeURIComponent).join('/');
        link.target='_blank';link.rel='noopener noreferrer';row.append(link);
      }else row.append(node('span',file.path));
      if(file.path===work.entry && online)row.append(node('span','入口','file-entry muted'));
      files.append(row);
    }
    item.append(files);
  }
  const controls=node('div',undefined,'actions');
  if(work.receipt){
    if(work.status!=='deleted')controls.append(button('备份凭证',()=>download(work.receipt)));
    controls.append(button('移除本机记录',()=>confirmWork('forget',work)));
    if(online)controls.append(button(space?'领取到 '+space:'登录领取',()=>{if(space)confirmWork('claim',work);else login();}));
  }
  if(online)controls.append(button('下架',()=>confirmWork('unpublish',work)));
  if(work.status==='staged')controls.append(button('发布',()=>confirmWork('publish',work)));
  if(['staged','offline','blocked','deleting'].includes(work.status))controls.append(button('删除文件',()=>confirmWork('delete',work)));
  if(controls.childElementCount)item.append(controls);
  return item;
}
function workGroups(){
  return {
    online:lists.mine.filter(w=>w.status==='published'),
    unpublished:lists.mine.filter(w=>!['published','deleted','expired'].includes(w.status)),
    deleted:lists.mine.filter(w=>w.status==='deleted'),
    guest:lists.guest
  };
}
function drawLists() {
  const groups=workGroups();
  for(const control of document.querySelectorAll('[data-work-tab]')){
    const tab=control.dataset.workTab;
    control.setAttribute('aria-pressed',String(tab===workTab));
    $('count-'+tab).textContent=groups[tab].length;
  }
  const draw=(id,works)=>$(id).replaceChildren(...(works.length?works.map(card):[node('li','暂无内容','muted')]));
  $('personal').hidden=workTab==='guest'||!space;
  $('guest-group').hidden=workTab!=='guest';
  $('works-login').hidden=!!space||workTab==='guest';
  $('guest-usage').textContent=lists.guest.length+' 份 · '+bytes(lists.guest.reduce((total,work)=>total+work.bytes,0));
  draw('personal-list',workTab==='guest'?[]:groups[workTab]);
  draw('guest-list',workTab==='guest'?groups.guest:[]);
}
document.querySelectorAll('[data-work-tab]').forEach(control=>control.addEventListener('click',()=>{
  workTab=control.dataset.workTab;drawLists();
}));

$('confirm-form').addEventListener('submit', async event => {
  event.preventDefault();
  const { action, work, space: target } = confirmation;
  const submit = $('confirm-submit');
  submit.disabled = true;
  message('', $('confirm-error'));
  try {
    if (action === 'forget') forget(work.id);
    if (action === 'claim') {
      const slug = $('claim-slug').value.trim().toLowerCase();
      if (confirmation.slug !== slug) { confirmation.slug = slug; confirmation.key = crypto.randomUUID(); }
      await api('/works/' + work.id + '/claim', {
        method: 'POST', token: work.receipt.guest_token, key: confirmation.key, body: { path: slug, expected_space: target }
      });
      forget(work.id);
      message('已领取到 ' + target + '，原链接仍可用。');
    }
    if (action === 'publish') {
      const slug=$('claim-slug').value.trim().toLowerCase();
      if(confirmation.slug!==slug||!confirmation.key){confirmation.slug=slug;confirmation.key=crypto.randomUUID();}
      const published=await api('/works/'+work.id+'/publish',{method:'POST',token:work.receipt?.guest_token,key:confirmation.key,body:slug?{path:slug}:{}});
      if(work.receipt)saveReceipt({...work.receipt,guest_path:published.path,published_at:published.published_at});
      workTab=work.receipt?'guest':'online';message('已发布。');
    }
    if (action === 'unpublish') await api('/works/' + work.id + '/unpublish', { method: 'POST', token: work.receipt?.guest_token });
    if (action === 'delete') await api('/works/' + work.id, { method: 'DELETE', token: work.receipt?.guest_token });
    $('confirm').close();
    refreshLists();
  } catch (error) {
    message([error.message, error.detail?.suggested && '可尝试 ' + error.detail.suggested].filter(Boolean).join('。'), $('confirm-error'));
  } finally { submit.disabled = false; }
});

$('report-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('button');
  submit.disabled = true;
  try {
    const data = await api('/reports', { method: 'POST', body: Object.fromEntries(new FormData(form)) });
    form.reset();
    message('举报已提交，编号 ' + data.id);
  } catch (error) { message(error.message); }
  finally { submit.disabled = false; }
});

if(new URLSearchParams(location.search).get('login_error')==='oneauth'){
  history.replaceState(null,'',location.pathname);message('OneAuth 登录未完成，请重新登录。');
}
setSpace(null);
showSection(location.pathname, false);
if (location.pathname !== '/works') api('/session').then(identity => setSpace(identity.space,identity.email)).catch(error => message(error.message));

// Public publish-entry page views only: no guest credentials, file names, document URLs, or account information.
if (location.hostname === 'miao.minapp.xin' && location.pathname === '/' && !location.search && !location.hash && navigator.doNotTrack !== '1') {
  let referrer = '';
  try {
    const source = new URL(document.referrer);
    if (source.origin !== location.origin && /^https?:$/.test(source.protocol)) referrer = source.origin;
  } catch {}
  void fetch('https://umami.minapp.xin/api/send', {
    method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer', keepalive: true,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'event', payload: {
      website: '8c509916-2af4-58ad-bccf-52f87a2ea0a2', hostname: location.hostname,
      url: '/', title: 'MIAO', referrer, language: navigator.language,
      screen: window.screen.width + 'x' + window.screen.height,
    } }),
  }).catch(() => {});
}
